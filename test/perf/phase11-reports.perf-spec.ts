import { readFileSync, writeFileSync } from 'node:fs';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import { createPrismaClient, PrismaService, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const N = Number(process.env.PERF_N ?? 5_000);
const DAYS = Number(process.env.PERF_DAYS ?? 400);
const RUNS = Number(process.env.PERF_RUNS ?? 20);
/** Longer periods: fewer requests, they are measured to know them (REPORT_TIMEOUT_MS is what stops them) */
const LONG_RUNS = Number(process.env.PERF_LONG_RUNS ?? 5);
const MONTH_MS = Number(process.env.PERF_REPORT_CEILING_MS ?? 2_000);
const LONG_MS = Number(process.env.PERF_REPORT_LONG_CEILING_MS ?? 10_000);
/** The longest period of each report for the large areas instead of a month, only to know the times */
const LONGEST = process.env.PERF_LARGE_LONGEST === '1';
const LARGE_MS = Number(process.env.PERF_REPORT_LARGE_AREA_CEILING_MS ?? 5_000);
/**
 * Building the data takes much longer than measuring. PERF_STAGE=build stops after it and writes who logs in to
 * PERF_STATE; PERF_STAGE=measure reads that file and builds nothing (with a setup that does not reset the database).
 * PERF_STAGE=plans adds the planned work and the small organization to data that was built without them.
 */
const STAGE = process.env.PERF_STAGE;
const BUILDS = STAGE === 'build' || STAGE === 'plans';
const STATE = process.env.PERF_STATE ?? '';
const PERSON_MS = Number(process.env.PERF_REPORT_PERSON_CEILING_MS ?? 500);
/** RPT-10 works out the coverage of all customers, however few people are asked for (GAPS, Phase 14) */
const COVERAGE_MS = 4_000;
/** An order by a value of the visit needs the visit of each of 320,000 rows, not only of the page (GAPS) */
const BY_VISIT_MS = 8_000;
type State = { code: string; adminEmail: string; mobile: string; today: IsoDay; small?: Login };
const D = (day: string) => new Date(`${day}T00:00:00Z`);
/** Who logs in to the small organization */
type Login = { code: string; adminEmail: string };
type Page = { pagination: { total: number }; rows: { cells: Record<string, unknown> }[] };

/**
 * PHASE11_CONTRACT §11.1: standard reports of an organization with 5 000 people and 400 days of facts, attendance,
 * visits (2 a day) and location summaries: Root > 100 areas > 10 teams > 5 places, one person on each place. First page
 * with totals over one month ≤ 2 s; last page, other orders and a year (or the longest period of the report) beside it.
 */
describeDb(`Phase 11 stress — standard reports of ${N} people × ${DAYS} days`, () => {
  let h: Harness;
  let app: PrismaClient;
  let admin: WebSession;
  let manager: WebSession;
  let smallAdmin: WebSession | null = null;
  /** The large organization */
  let big = '';
  let month: { from: IsoDay; to: IsoDay };
  const times: Record<string, number> = {};
  const log = (s: string) => process.stdout.write(`[perf] phase11 reports ${s}\n`);

  const PLAN_TABLES = [
    ...['plans', 'plan_items', 'exception_events', 'carry_forward_records'],
    ...['customers', 'customer_assignments', 'visits'],
  ];
  /**
   * The planned work of the visits of the last 200 days, in weekly plans: of 8 visits 7 were planned, and 1 more item of
   * 16 was missed, with its exception and the decision to carry it forward. Then an organization with 6 people whose
   * rows lie among all of these.
   */
  const plannedWork = async (large: string): Promise<Login> => {
    const S = await seedTestTenant(h, 'P11RS');
    for (const x of PLAN_TABLES) await h.owner.$executeRawUnsafe(`ALTER TABLE ${x} DISABLE TRIGGER USER`);
    const since = addDays(S.today, -Math.min(DAYS, 200));
    await h.owner.$executeRaw`
      INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, status, check_in_at, check_out_at, completed_at)
      SELECT gen_random_uuid(), u.tenant_id, ${S.customerIds[0]}::uuid, u.id, d, 'COMPLETED', d + interval '5 hours',
             d + interval '6 hours', d + interval '6 hours'
        FROM users u CROSS JOIN generate_series(${since}::date, ${addDays(S.today, -1)}::date, interval '1 day') d
       WHERE u.tenant_id = ${S.tenantId}::uuid`;
    for (const t of [large, S.tenantId]) {
      const wf = await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId: t, key: 'plan', isPublished: true },
      });
      const live = (wf.definition as { states: { code: string; category: string }[] }).states.find(
        (x) => x.category === 'IN_PROGRESS',
      )!.code;
      await h.owner.$executeRaw`
        INSERT INTO customers (id, tenant_id, code, name, visit_every_days, created_at, updated_at)
        SELECT gen_random_uuid(), ${t}::uuid, 'RPC-' || g, 'Customer ' || g, (ARRAY[7, 14, 30])[1 + g % 3],
               ${since}::date - 200, now()
          FROM generate_series(1, ${t === large ? 50_000 : 50}::int) g`;
      // each of these belongs to a person, who made the visits of the last 60 days to them (RPT-10)
      await h.owner.$executeRaw`
        INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, valid_from)
        SELECT gen_random_uuid(), c.tenant_id, c.id, u.id, c.created_at
          FROM (SELECT x.*, row_number() OVER (ORDER BY x.code) AS n FROM customers x
                 WHERE x.tenant_id = ${t}::uuid AND x.code LIKE 'RPC-%') c
          JOIN (SELECT x.id, row_number() OVER (ORDER BY x.id) AS n, count(*) OVER () AS people FROM users x
                 WHERE x.tenant_id = ${t}::uuid) u ON u.n = 1 + c.n % u.people`;
      await h.owner.$executeRaw`
        UPDATE visits v SET customer_id = o.ids[1 + (hashtext(v.id::text) & 1023) % cardinality(o.ids)]
          FROM (SELECT user_id, array_agg(customer_id) AS ids FROM customer_assignments
                 WHERE tenant_id = ${t}::uuid AND valid_to IS NULL AND user_id IS NOT NULL GROUP BY user_id) o
         WHERE v.tenant_id = ${t}::uuid AND v.user_id = o.user_id AND v.planned_date >= ${addDays(S.today, -60)}::date`;
      await h.owner.$executeRaw`
        INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date)
        SELECT gen_random_uuid(), ${t}::uuid, 'WEEK', d, d + interval '6 days'
          FROM generate_series(date_trunc('week', ${since}::date), ${S.today}::date, interval '7 days') d
        ON CONFLICT DO NOTHING`;
      await h.owner.$executeRaw`
        INSERT INTO plans (id, tenant_id, period_id, kind, owner_user_id, status, workflow_version)
        SELECT gen_random_uuid(), u.tenant_id, pp.id, 'WEEK', u.id, ${live}, ${wf.version}
          FROM users u JOIN planning_periods pp ON pp.tenant_id = u.tenant_id AND pp.kind = 'WEEK'
           AND pp.end_date >= ${since}::date AND pp.start_date < ${S.today}::date
         WHERE u.tenant_id = ${t}::uuid`;
      await h.owner.$executeRawUnsafe('ANALYZE plans');
      await h.owner.$executeRaw`
        WITH c AS (SELECT array_agg(id) AS ids FROM customers WHERE tenant_id = ${t}::uuid)
        INSERT INTO plan_items (id, tenant_id, plan_id, user_id, date, item_type, customer_id, sequence, state, visit_id)
        SELECT gen_random_uuid(), v.tenant_id, pl.id, v.user_id, v.planned_date, 'VISIT',
               CASE WHEN x.missed THEN c.ids[1 + (hashtext(v.id::text) & 1023) % cardinality(c.ids)] ELSE v.customer_id END,
               1, CASE WHEN x.missed THEN 'MISSED' ELSE 'EXECUTED' END, CASE WHEN NOT x.missed THEN v.id END
          FROM c CROSS JOIN visits v JOIN planning_periods pp ON pp.tenant_id = v.tenant_id AND pp.kind = 'WEEK'
           AND v.planned_date BETWEEN pp.start_date AND pp.end_date
          JOIN plans pl ON pl.period_id = pp.id AND pl.owner_user_id = v.user_id
         CROSS JOIN LATERAL (VALUES (FALSE, (hashtext(v.id::text) & 7) <> 0), (TRUE, (hashtext(v.id::text) & 15) = 1)) x(missed, made)
         WHERE v.tenant_id = ${t}::uuid AND v.planned_date >= ${since}::date AND v.deleted_at IS NULL AND x.made`;
      await h.owner.$executeRaw`
        INSERT INTO exception_events (id, tenant_id, kind, user_id, customer_id, plan_item_id, date, reason_code, status, source)
        SELECT gen_random_uuid(), i.tenant_id, 'MISSED', i.user_id, i.customer_id, i.id, i.date, 'OTHER', 'CLOSED', 'JOB'
          FROM plan_items i WHERE i.tenant_id = ${t}::uuid AND i.state = 'MISSED'`;
      await h.owner.$executeRaw`
        INSERT INTO carry_forward_records (id, tenant_id, origin_item_id, from_item_id, decision, customer_id, original_user_id,
               original_date, new_user_id, new_date, chain_count, created_at)
        SELECT gen_random_uuid(), i.tenant_id, i.id, i.id, 'CARRY_FORWARD', i.customer_id, i.user_id, i.date, i.user_id,
               i.date + 1, 1, i.date + interval '14 hours'
          FROM plan_items i WHERE i.tenant_id = ${t}::uuid AND i.state = 'MISSED'`;
    }
    for (const x of PLAN_TABLES) {
      await h.owner.$executeRawUnsafe(`ALTER TABLE ${x} ENABLE TRIGGER USER`);
      await h.owner.$executeRawUnsafe(`VACUUM ANALYZE ${x}`);
    }
    log(`${await h.owner.planItem.count()} planned items`);
    return { code: S.code, adminEmail: S.adminEmail };
  };

  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
    const start = async (x: State) => {
      const last = addDays(`${x.today.slice(0, 8)}01`, -1);
      month = { from: `${last.slice(0, 8)}01`, to: last };
      big = (await h.owner.tenant.findUniqueOrThrow({ where: { code: x.code } })).id;
      admin = await webLogin(h, x.code, x.adminEmail, DEMO_PASSWORD);
      manager = await webLogin(h, x.code, x.mobile, DEMO_PASSWORD);
      if (x.small) smallAdmin = await webLogin(h, x.small.code, x.small.adminEmail, DEMO_PASSWORD);
    };
    if (STAGE === 'measure' || STAGE === 'plans') {
      const x = JSON.parse(readFileSync(STATE, 'utf8')) as State;
      if (STAGE === 'plans') {
        const { id } = await h.owner.tenant.findUniqueOrThrow({ where: { code: x.code } });
        x.small = await plannedWork(id);
        writeFileSync(STATE, JSON.stringify(x));
      }
      return start(x);
    }
    const T = await seedTestTenant(h, 'P11RP');
    const t = T.tenantId;
    const id = `'${t}'::uuid`;
    const t0 = performance.now();
    const sql = (q: string) => h.owner.$executeRawUnsafe(q);
    const top = T.nodeIds.ORG_REPORTING!.root!;
    let above = `n.id = '${top}'::uuid`;
    let order = 100;
    await h.owner.tenant.update({ where: { id: t }, data: { maxHierarchyLevels: 10 } });
    for (const [key, per] of [
      ['PAREA', 100],
      ['PTEAM', 10],
      ['PPLACE', Math.ceil(N / 1000)],
    ] as const) {
      const l = await h.owner.hierarchyLevel.create({
        data: { tenantId: t, treeKey: 'ORG_REPORTING', levelOrder: (order += 10), key, labels: { en: key } },
      });
      await sql(
        `INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, created_at, updated_at)
         SELECT gen_random_uuid(), ${id}, 'ORG_REPORTING', '${l.id}'::uuid, n.id, '${key}-' || row_number() OVER (),
                '${key} ' || row_number() OVER (), now() - interval '500 days', now()
           FROM hierarchy_nodes n CROSS JOIN generate_series(1, ${per}) WHERE n.tenant_id = ${id} AND ${above}`,
      );
      above = `n.level_id = '${l.id}'::uuid`;
    }
    await sql('ANALYZE hierarchy_nodes');
    await withTenantTx(app, t, (tx) => closureRebuildTree(tx, t, 'ORG_REPORTING'), { timeoutMs: 300_000 });
    const own = `tenant_id = ${id} AND tree_key = 'ORG_REPORTING'`;
    await sql(`DELETE FROM hierarchy_closure_history WHERE ${own}`);
    await sql(
      `INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
       SELECT tenant_id, tree_key, ancestor_id, descendant_id, depth, current_date - 500 FROM hierarchy_closure WHERE ${own}`,
    );
    await sql(
      `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
       SELECT gen_random_uuid(), ${id}, 'RP-' || g, 'Person ' || g, '6' || lpad(g::text, 9, '0'), now()
         FROM generate_series(1, ${N}) g`,
    );
    await sql(
      `WITH b AS (SELECT n.id, row_number() OVER (ORDER BY md5(n.code)) AS rn FROM hierarchy_nodes n WHERE ${above}),
            u AS (SELECT id, row_number() OVER (ORDER BY employee_code) AS rn FROM users
                   WHERE tenant_id = ${id} AND employee_code LIKE 'RP-%')
       INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
       SELECT gen_random_uuid(), ${id}, 'ORG_REPORTING', b.id, u.id, true, current_date - 500 FROM b JOIN u USING (rn)`,
    );
    await sql(
      `INSERT INTO user_roles (id, tenant_id, user_id, role_id)
       SELECT gen_random_uuid(), ${id}, u.id, (SELECT r.id FROM roles r WHERE r.tenant_id = ${id} AND r.deleted_at IS NULL
                              AND 'att.record.mark' = ANY(r.permission_keys) ORDER BY r.created_at LIMIT 1)
         FROM users u WHERE u.tenant_id = ${id} AND u.employee_code LIKE 'RP-%'`,
    );
    // person-days; `g` spreads the values, so an order by any column has something to sort. One day in 32 is without visits
    await sql(
      `CREATE UNLOGGED TABLE rp_days AS
       SELECT a.user_id, a.node_id, d::date AS date, (hashtext(a.user_id::text || d::text) & 1023) AS g,
              (d::date + time '09:00') AT TIME ZONE 'Asia/Kolkata' AS start
         FROM node_user_assignments a JOIN users u ON u.id = a.user_id AND u.employee_code LIKE 'RP-%'
        CROSS JOIN generate_series(current_date - ${DAYS}, current_date - 1, interval '1 day') d
        WHERE a.tenant_id = ${id} AND a.tree_key = 'ORG_REPORTING'`,
    );
    // the marks of the KPI triggers are thrown away below; without the triggers the build takes minutes less
    for (const x of ['attendance_days', 'visits', 'location_daily_summaries', 'leave_requests'])
      await sql(`ALTER TABLE ${x} DISABLE TRIGGER USER`);
    await sql(
      `INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, working_day, attended_days,
         planned_visits, planned_to_date, completed_visits, completed_planned_visits, unplanned_visits, productive_visits,
         missed_visits, pending_visits, distance_km, half_days, absent_days, leave_days, late_days, early_exit_days,
         late_minutes, worked_minutes, worked_off_days, expected_minutes, tracked_minutes, tracking_gaps, dyn)
       SELECT ${id}, user_id, date, 'LIVE', node_id, 1, 1, 2, 2, v, v, 0, v / 2, 2 - v, 0, g / 10.0, 0, 0, 0,
              (g % 5 = 0)::int, 0, g % 60, 480, 0, 540, 540 - g / 2,
              CASE WHEN g % 2 = 0 THEN jsonb_build_array(jsonb_build_array(
                (extract(epoch FROM start + interval '3 hours') * 1000)::bigint,
                (extract(epoch FROM start + interval '4 hours') * 1000)::bigint)) ELSE '[]'::jsonb END,
              '{}'::jsonb FROM (SELECT *, CASE WHEN g % 32 = 0 THEN 0 ELSE 2 END AS v FROM rp_days) d`,
    );
    await sql(
      `INSERT INTO attendance_days (id, tenant_id, user_id, date, check_in_at, check_out_at, status_code, status_codes,
         late_minutes, early_exit_minutes, worked_minutes)
       SELECT gen_random_uuid(), ${id}, user_id, date, start + (g % 60) * interval '1 minute', start + interval '9 hours',
              CASE WHEN g % 5 = 0 THEN 'LATE' ELSE 'PRESENT' END, ARRAY[CASE WHEN g % 5 = 0 THEN 'LATE' ELSE 'PRESENT' END],
              CASE WHEN g % 5 = 0 THEN g % 60 ELSE 0 END, 0, 540 - g % 60 FROM rp_days`,
    );
    await sql(
      `INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, status, check_in_at, check_out_at, completed_at)
       SELECT gen_random_uuid(), ${id}, '${T.customerIds[0]}'::uuid, user_id, date, 'COMPLETED', start + v * interval '2 hours',
              start + v * interval '2 hours' + interval '30 minutes', start + v * interval '2 hours' + interval '30 minutes'
         FROM rp_days CROSS JOIN generate_series(1, 2) v WHERE g % 32 <> 0`,
    );
    await sql(
      `INSERT INTO location_daily_summaries (id, tenant_id, user_id, date, first_at, last_at, samples, distance_km, stops,
         moving_minutes, idle_minutes, mock_count)
       SELECT gen_random_uuid(), ${id}, user_id, date, start, start + interval '9 hours', 108, g / 10.0,
              '[{"m":1},{"m":2},{"m":3}]'::jsonb, 200, 340, (g % 100 = 0)::int FROM rp_days`,
    );
    await sql(
      `INSERT INTO leave_requests (id, tenant_id, user_id, type_code, from_date, to_date, days, status, reason, updated_at)
       SELECT gen_random_uuid(), ${id}, user_id, 'CL', date, date, 1, 'APPROVED', 'x', now() FROM rp_days WHERE g % 20 = 0`,
    );
    // every second person-day has one stored gap; one in ten of these was offline, the others have no known reason
    await sql(
      `INSERT INTO tracking_alerts (tenant_id, user_id, kind, started_at, ended_at)
       SELECT ${id}, user_id, 'OFFLINE', start + interval '3 hours', start + interval '4 hours' FROM rp_days WHERE g % 20 = 0`,
    );
    for (const x of ['attendance_days', 'visits', 'location_daily_summaries', 'leave_requests'])
      await sql(`ALTER TABLE ${x} ENABLE TRIGGER USER`);
    for (const x of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
      await sql(`DELETE FROM ${x} WHERE tenant_id = ${id}`);
    await sql('DROP TABLE rp_days');
    for (const x of [
      'kpi_daily_facts',
      'attendance_days',
      'visits',
      'location_daily_summaries',
      'leave_requests',
      'tracking_alerts',
      'hierarchy_closure',
      'hierarchy_closure_history',
      'node_user_assignments',
      'users',
    ])
      await sql(`VACUUM ANALYZE ${x}`);
    const area = await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: t, code: 'PAREA-1' } });
    await h.owner.nodeUserAssignment.updateMany({
      where: { tenantId: t, userId: T.managerId },
      data: { isPrimary: false },
    });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: t,
        treeKey: 'ORG_REPORTING',
        nodeId: area.id,
        userId: T.managerId,
        isPrimary: true,
        effectiveFrom: D('2025-01-01'),
      },
    });
    const { mobile } = await h.owner.user.findUniqueOrThrow({ where: { id: T.managerId } });
    const small = await plannedWork(t);
    const state: State = { code: T.code, adminEmail: T.adminEmail, mobile, today: T.today, small };
    if (STATE) writeFileSync(STATE, JSON.stringify(state));
    await start(state);
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: t } });
    log(`built in ${Math.round((performance.now() - t0) / 1000)} s, ${await h.owner.visit.count()} visits`);
  }, 10_800_000);
  afterAll(async () => {
    log(`p95 (ms, N=${N}, days=${DAYS}): ${JSON.stringify(times)}`);
    await app?.$disconnect();
    await h?.close();
  });

  const run = (s: WebSession, code: string, body: object) =>
    h
      .http()
      .post(`/api/v1/reports/${code}/run`)
      .set(s.headers)
      .send({ pageSize: 100, ...body });
  const slow: string[] = [];
  /** Rows of the tree's history and of the people's places that were read so far, every repetition counted */
  const looked = async (): Promise<number> => {
    // a connection hands in its counts with the first transaction that ends a second after the last time
    await new Promise((done) => setTimeout(done, 1_100));
    const prisma = h.app.get(PrismaService);
    await Promise.all(
      Array.from({ length: 20 }, () => prisma.withTenant(big, (tx) => tx.$executeRaw`SELECT pg_sleep(0.1)`)),
    );
    const [r] = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT sum(t.seq_tup_read + (SELECT sum(i.idx_tup_read) FROM pg_stat_user_indexes i WHERE i.relid = t.relid))::float8 AS n
        FROM pg_stat_user_tables t WHERE t.relname IN ('hierarchy_closure_history', 'node_user_assignments')`;
    return r!.n;
  };
  const measure = async (name: string, limit: number, runs: number, ask: () => ReturnType<typeof run>) => {
    const ms: number[] = [];
    let page: Page | null = null;
    for (let i = runs > 5 ? -2 : -1; i < runs; i++) {
      const t0 = performance.now();
      const r = await ask();
      if (r.status !== 200) {
        slow.push(`${name}: ${r.status} ${JSON.stringify(r.body.error).slice(0, 200)}`);
        log(slow.at(-1)!);
        return null;
      }
      page = r.body.data as Page;
      if (i >= 0) ms.push(performance.now() - t0);
    }
    ms.sort((a, b) => a - b);
    times[name] = Math.round(ms[Math.ceil(ms.length * 0.95) - 1]!);
    log(`${name}: median ${Math.round(ms[Math.floor(ms.length / 2)]!)}, p95 ${times[name]}, limit ${limit}`);
    if (times[name] > limit) slow.push(`${name}: ${times[name]} ms > ${limit}`);
    return page;
  };

  it.runIf(BUILDS)('the data is built', async () => {
    expect(await h.owner.kpiDailyFact.count()).toBeGreaterThanOrEqual(N * DAYS);
  });

  // code, longest period in days, a number or percentage to sort by, an own filter (RPT-02 has none: a search instead)
  const REPORTS = [
    ['RPT-01', 365, 'worked', { status: ['LATE'] }],
    ['RPT-02', 365, 'worked', null],
    ['RPT-03', 365, 'minutes', { min_minutes: 30 }],
    ['RPT-04', 365, 'days', { state: ['APPROVED'] }],
    ['RPT-05', 92, 'done', { no_visits: true }],
    ['RPT-06', 92, 'distance', { mock: true }],
    ['RPT-07', 92, 'compliance', { below: 80 }],
  ] as const;
  const ALL_REPORTS = '01,02,03,04,05,06,07,08,09,10,11,12,13,22'.replace(/\d+/g, (n) => `RPT-${n}`);
  const memory = (when: string) => {
    const m = process.memoryUsage();
    const mb = (n: number) => Math.round(n / 1_048_576);
    log(`memory of the server with the test ${when}: ${mb(m.rss)} MB, heap ${mb(m.heapUsed)} MB`);
  };

  it.skipIf(BUILDS).each(REPORTS)(
    '%s: a month, with totals ≤ 2 s: first page, last page, another order, a filter, one area',
    async (code, _longest, key, own) => {
      slow.length = 0;
      memory(`before ${code}`);
      const ask = (s: WebSession, body: object, filters: object = {}) =>
        run(s, code, { ...body, filters: { period: month, ...filters } });
      const first = await measure(`${code} month first`, MONTH_MS, RUNS, () => ask(admin, {}));
      expect(first?.rows).toHaveLength(100);
      log(`${code} month: ${first!.pagination.total} rows`);
      const page = Math.ceil(first!.pagination.total / 100);
      await measure(`${code} month last`, MONTH_MS, RUNS, () => ask(admin, { page }));
      await measure(`${code} month by ${key}`, MONTH_MS, RUNS, () => ask(admin, { sort: { key, dir: 'DESC' } }));
      const some = await measure(`${code} month filter`, MONTH_MS, RUNS, () =>
        own ? ask(admin, {}, own) : ask(admin, { q: 'Person 12' }),
      );
      log(`${code} month filter: ${some?.pagination.total} rows`);
      // a filter without any row measures nothing
      expect(some?.pagination.total).toBeGreaterThan(0);
      const area = await measure(`${code} month area`, MONTH_MS, RUNS, () => ask(manager, {}));
      expect(area?.rows.length).toBeGreaterThan(0);
      memory(`after ${code}`);
      expect(slow).toEqual([]);
    },
    1_800_000,
  );

  /** A node as if it stood above the first `areas` areas on these days; nothing else of the tree changes */
  type Big = [name: string, areas: number, spans: [IsoDay, IsoDay | null][]];
  const long = () => addDays(month.from, -500);
  /** Asks every report for each of these nodes and for the top node */
  const large = async (wanted: Big[], what = '') => {
    slow.length = 0;
    const top = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId: big, treeKey: 'ORG_REPORTING', parentId: null },
    });
    const { id: _id, metadata: _metadata, labels: _labels, boundary: _boundary, ...copy } = top;
    const nodes = [{ id: top.id, name: 'everybody' }];
    const made: string[] = [];
    try {
      for (const [name, areas, spans] of wanted) {
        const code = `PBIG-${made.length}`;
        const n = await h.owner.hierarchyNode.create({ data: { ...copy, parentId: top.id, code } });
        made.push(n.id);
        nodes.unshift({ id: n.id, name });
        for (const [i, [since, until]] of spans.entries())
          await h.owner.$executeRaw`
            INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from, valid_to)
            SELECT c.tenant_id, c.tree_key, ${n.id}::uuid, c.descendant_id, c.depth + 1 + ${i}::int, ${since}::date, ${until}::date
              FROM hierarchy_closure c JOIN hierarchy_nodes a ON a.id = c.ancestor_id AND a.code LIKE 'PAREA-%'
             WHERE split_part(a.code, '-', 2)::int <= ${areas}
             UNION ALL SELECT ${n.tenantId}::uuid, 'ORG_REPORTING', x.a::uuid, ${n.id}::uuid, x.d, ${since}::date, ${until}::date
              FROM (VALUES (${n.id}, 0), (${top.id}, 1)) x(a, d)`;
      }
      for (const [code, longest] of REPORTS)
        for (const { id, name } of nodes) {
          const period = LONGEST ? { from: addDays(month.to, 1 - longest), to: month.to } : month;
          const title = `${code} ${LONGEST ? longest : 'month'} of ${name}${what}`;
          const page = await measure(title, LARGE_MS, LONG_RUNS, () =>
            run(admin, code, { filters: { period, nodeId: id } }),
          );
          // a fact on a node that is younger than the period is still looked up; the place of each person and day is not
          const before = await looked();
          await run(admin, code, { filters: { period, nodeId: id } });
          const n = (await looked()) - before;
          log(`${title}: ${page?.pagination.total} rows, ${n} rows of tree and places read`);
          if (n > N * 30 * 6) slow.push(`${title}: ${n} rows of tree and places read`);
        }
    } finally {
      await h.owner
        .$executeRaw`DELETE FROM hierarchy_closure_history WHERE descendant_id = ANY(${made}::uuid[]) OR ancestor_id = ANY(${made}::uuid[])`;
      await h.owner.hierarchyNode.deleteMany({ where: { id: { in: made } } });
    }
    expect(slow).toEqual([]);
  };

  it.skipIf(BUILDS)(
    'a month of a large area, of everybody, and of a tree that began or was arranged anew within the month',
    () => {
      // a new tree began on the third day; one that was arranged anew has two entries per node, before and after that day
      const [begun, turned] = [addDays(month.from, 2), addDays(month.from, 11)];
      return large([
        [
          'a tree arranged anew',
          100,
          [
            [long(), turned],
            [turned, null],
          ],
        ],
        ['a new tree', 100, [[begun, null]]],
        ['60 areas', 60, [[long(), null]]],
        ['20 areas', 20, [[long(), null]]],
        ['10 areas', 10, [[long(), null]]],
      ]);
    },
    1_800_000,
  );

  /**
   * Most people of the area changed their place within the month: they joined one after the other, as in an organization
   * that brings its people in gradually, or all of them moved. `moves` = the day on which person `p` leaves for the
   * place of somebody else, two fifths of all people further on (so out of, into, or within the 60 areas).
   */
  const JOINED = Number(process.env.PERF_JOINED_DAYS ?? 30);
  it.skipIf(BUILDS).each([
    [`joined on ${JOINED} days`, Prisma.sql`p.r % ${JOINED}::int`, null],
    ['all moved on one day', null, Prisma.sql`14`],
    [`moved on ${JOINED} days`, null, Prisma.sql`p.r % ${JOINED}::int`],
    ['joined on 15 days, then moved on 15 days', Prisma.sql`p.r % 15`, Prisma.sql`15 + p.r / 15 % 15`],
  ] as const)(
    'a month of a large area whose people %s',
    async (what, joins, moves) => {
      const from = addDays(month.to, 1 - JOINED);
      // `rp_places` stays when a run is stopped half way: the places can be taken back from it
      const [change, back] = [
        async (tx: Prisma.TransactionClient) => {
          await tx.$executeRaw`CREATE TABLE rp_places AS SELECT * FROM node_user_assignments`;
          await tx.$executeRaw`CREATE TEMP TABLE rp_people ON COMMIT DROP AS
            SELECT a.id, a.tenant_id, a.user_id, a.node_id, (row_number() OVER (ORDER BY md5(u.employee_code)))::int AS r
              FROM node_user_assignments a JOIN users u ON u.id = a.user_id AND u.employee_code LIKE 'RP-%'
             WHERE a.tree_key = 'ORG_REPORTING' AND a.is_primary`;
          if (joins)
            await tx.$executeRaw`UPDATE node_user_assignments a SET effective_from = ${from}::date + ${joins}
              FROM rp_people p WHERE p.id = a.id`;
          if (!moves) return;
          await tx.$executeRaw`UPDATE node_user_assignments a SET effective_to = ${from}::date + ${moves}
            FROM rp_people p WHERE p.id = a.id`;
          await tx.$executeRaw`
            INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
            SELECT gen_random_uuid(), p.tenant_id, 'ORG_REPORTING', q.node_id, p.user_id, true, ${from}::date + ${moves} + 1
              FROM rp_people p JOIN rp_people q ON q.r = (p.r + ${Math.floor(N * 0.4)}::int) % ${N}::int + 1`;
        },
        async (tx: Prisma.TransactionClient) => {
          await tx.$executeRaw`DELETE FROM node_user_assignments`;
          await tx.$executeRaw`INSERT INTO node_user_assignments SELECT * FROM rp_places`;
          await tx.$executeRaw`DROP TABLE rp_places`;
        },
      ].map(
        (act) => () =>
          h.owner.$transaction(
            async (tx) => {
              // no marks for the facts: the reports are asked, nothing is counted
              await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
              await act(tx);
            },
            { timeout: 120_000 },
          ),
      );
      await change!();
      try {
        await h.owner.$executeRaw`ANALYZE node_user_assignments`;
        await large([['60 areas', 60, [[long(), null]]]], ` whose people ${what}`);
      } finally {
        await back!();
        await h.owner.$executeRaw`ANALYZE node_user_assignments`;
      }
    },
    1_800_000,
  );

  /** Asks as right after a large import: before PostgreSQL has any statistics */
  const withoutStatistics = async (ask: () => Promise<void>) => {
    const own = Prisma.sql`relnamespace = 'public'::regnamespace`;
    // autovacuum stays away meanwhile: these tables keep their visibility map, which a freshly imported table does not
    // have, so a VACUUM would read a few nearly empty pages and take 4 million visits for 1 753
    const autovacuum = (how: string) =>
      h.owner.$executeRawUnsafe(`DO $$ DECLARE t REGCLASS; BEGIN
        FOR t IN SELECT oid FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace LOOP
          EXECUTE format('ALTER TABLE %s ${how}', t); END LOOP; END $$`);
    await autovacuum('SET (autovacuum_enabled = off)');
    try {
      await h.owner.$executeRaw`DELETE FROM pg_statistic WHERE starelid IN (SELECT oid FROM pg_class WHERE ${own})`;
      await h.owner
        .$executeRaw`UPDATE pg_class SET reltuples = -1, relpages = 0, relallvisible = 0 WHERE relkind = 'r' AND ${own}`;
      await ask();
    } finally {
      await autovacuum('RESET (autovacuum_enabled)');
      await h.owner.$executeRaw`ANALYZE`;
    }
  };

  /**
   * The same month for one person, 50 people and everybody, and for a small organization: a report about few people must
   * not read what the others have, in its own or in another organization (the review of d126fc5: RPT-09 and 13 read
   * every visit of the installation).
   */
  it.skipIf(BUILDS).each(['with', 'without'] as const)(
    'every report for one person, 50 people, everybody and a small organization, %s statistics',
    async (how) => {
      slow.length = 0;
      const one = await h.owner.user.findFirstOrThrow({ where: { tenantId: big, employeeCode: 'RP-77' } });
      const area = await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: big, code: 'PAREA-1' } });
      const top = await h.owner.hierarchyNode.findFirstOrThrow({
        where: { tenantId: big, treeKey: 'ORG_REPORTING', parentId: null },
      });
      const few = (code: string) => (code === 'RPT-10' ? COVERAGE_MS : how === 'with' ? PERSON_MS : MONTH_MS);
      const all = async () => {
        for (const code of (process.env.PERF_CODES ?? ALL_REPORTS).split(','))
          for (const [name, session, limit, filters] of [
            ['one person', admin, PERSON_MS, { userId: one.id }],
            ['50 people', admin, few(code), { nodeId: area.id }],
            ['a small organization', smallAdmin, PERSON_MS, {}],
            ['everybody', admin, LARGE_MS, {}],
            ['the top node', admin, LARGE_MS, { nodeId: top.id }],
          ] as const) {
            if (!session) continue;
            const page = await measure(`${code} ${how} statistics, ${name}`, limit, LONG_RUNS, () =>
              run(session, code, { filters: { period: month, ...filters } }),
            );
            log(`${code} ${name}: ${page?.pagination.total} rows`);
          }
        // the values of a visit, otherwise read for the rows of the page only, are then needed of every row
        if ((process.env.PERF_CODES ?? ALL_REPORTS).includes('RPT-09'))
          await measure(`RPT-09 ${how} statistics, everybody by check-in`, BY_VISIT_MS, LONG_RUNS, () =>
            run(admin, 'RPT-09', { filters: { period: month }, sort: { key: 'check_in', dir: 'DESC' } }),
          );
      };
      await (how === 'with' ? all() : withoutStatistics(all));
      expect(slow).toEqual([]);
    },
    1_800_000,
  );

  it.skipIf(BUILDS)(
    'RPT-07: a month by the reason of the gaps, stored or read from the positions',
    async () => {
      slow.length = 0;
      const days = Number(process.env.PERF_REASON_DAYS ?? 0);
      const period = days ? { from: month.from, to: addDays(month.from, days - 1) } : month;
      const ask = (body: object, filters: object = {}) =>
        run(admin, 'RPT-07', { ...body, filters: { period, reason: ['OFFLINE'], ...filters } });
      const [x] = await h.owner.$queryRaw<{ days: number; n: number }[]>`
      SELECT count(DISTINCT recorded_on)::int AS days, count(*)::int AS n FROM location_samples
       WHERE recorded_on BETWEEN ${period.from}::date AND ${period.to}::date`;
      log(`RPT-07: ${x!.n} positions on ${x!.days} days of ${period.from}..${period.to}`);
      const first = await measure('RPT-07 month reason first', MONTH_MS, RUNS, () => ask({}));
      log(`RPT-07 month reason: ${first?.pagination.total} rows`);
      const page = Math.ceil((first?.pagination.total ?? 1) / 100);
      await measure('RPT-07 month reason last', MONTH_MS, RUNS, () => ask({ page }));
      await measure('RPT-07 month reason by compliance', MONTH_MS, RUNS, () =>
        ask({ sort: { key: 'compliance', dir: 'DESC' } }),
      );
      const area = () => run(manager, 'RPT-07', { filters: { period, reason: ['OFFLINE'] } });
      const mine = await measure('RPT-07 month reason area', MONTH_MS, RUNS, area);
      // without any row the time says nothing
      expect(first?.pagination.total).toBeGreaterThan(0);
      expect(mine?.pagination.total).toBeGreaterThan(0);
      expect(slow).toEqual([]);
    },
    1_800_000,
  );

  it.skipIf(BUILDS).each(REPORTS)(
    '%s: the longest period of the report, first and last page and another order',
    async (code, longest, key) => {
      slow.length = 0;
      const filters = { period: { from: addDays(month.to, 1 - longest), to: month.to } };
      const name = `${code} ${longest} days`;
      const first = await measure(`${name} first`, LONG_MS, LONG_RUNS, () => run(admin, code, { filters }));
      if (first) {
        log(`${name}: ${first.pagination.total} rows`);
        const page = Math.ceil(first.pagination.total / 100);
        await measure(`${name} last`, LONG_MS, LONG_RUNS, () => run(admin, code, { filters, page }));
      }
      await measure(`${name} by ${key}`, LONG_MS, LONG_RUNS, () =>
        run(admin, code, { filters, sort: { key, dir: 'DESC' } }),
      );
      memory(`after ${name}`);
      expect(slow).toEqual([]);
    },
    1_800_000,
  );
});
