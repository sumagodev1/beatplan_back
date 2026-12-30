import { addDays, type IsoDay } from '../../src/common/dates.js';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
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
const ORGS = Number(process.env.PERF_ORGS ?? 2);
const RUNS = Number(process.env.PERF_RUNS ?? 20);
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
const D = (day: string) => new Date(`${day}T00:00:00Z`);

const CODES = [
  'planned_visits',
  'completed_visits',
  'missed_visits',
  'pending_visits',
  'visit_adherence_pct',
  'productive_visit_pct',
  'coverage_pct',
  'attendance_pct',
  'sales_value',
  'distance_travelled',
];

/**
 * PHASE11_CONTRACT §11.1 (B4a): figures of an organization with 5 000 people, 50 000 nodes, 50 000 customers in the
 * coverage of the month and 400 days of facts, beside a second one of the same size. p95 of 20 requests, after two that
 * are not counted. The tree: Root > 100 areas > 10 teams each > 49 places each; one person on each of the first 5 000.
 */
describeDb(`Phase 11 stress — figures of ${N} people × ${DAYS} days, ${ORGS} organizations`, () => {
  let h: Harness;
  let app: PrismaClient;
  let admin: WebSession;
  let manager: WebSession;
  let root = '';
  let area = '';
  let month: { from: IsoDay; to: IsoDay };
  const times: Record<string, number> = {};
  const log = (s: string) => process.stdout.write(`[perf] phase11 figures ${s}\n`);

  const build = async (T: Awaited<ReturnType<typeof seedTestTenant>>) => {
    const t = T.tenantId;
    const top = T.nodeIds.ORG_REPORTING!.root!;
    const sql = (q: string, ...v: unknown[]) => h.owner.$executeRawUnsafe(q, ...v);
    const own = `tenant_id = '${t}'::uuid AND tree_key = 'ORG_REPORTING'`;
    for (const table of [
      'node_user_assignments',
      'hierarchy_closure_history',
      'hierarchy_closure',
      'hierarchy_node_history',
    ])
      await sql(`DELETE FROM ${table} WHERE ${own}`);
    await sql(`UPDATE hierarchy_nodes SET parent_id = NULL WHERE ${own}`);
    await sql(`DELETE FROM hierarchy_nodes WHERE ${own} AND id <> '${top}'::uuid`);
    await h.owner.tenant.update({ where: { id: t }, data: { maxHierarchyLevels: 10 } });
    await h.owner.hierarchyLevel.deleteMany({
      where: { tenantId: t, treeKey: 'ORG_REPORTING', levelOrder: { gt: 10 } },
    });
    let above = `n.id = '${top}'::uuid`;
    for (const [order, key, per] of [
      [20, 'AREA', 100],
      [30, 'TEAM', 10],
      [40, 'PLACE', 49],
    ] as const) {
      const l = await h.owner.hierarchyLevel.create({
        data: { tenantId: t, treeKey: 'ORG_REPORTING', levelOrder: order, key, labels: { en: key } },
      });
      await sql(
        `INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, created_at, updated_at)
         SELECT gen_random_uuid(), '${t}'::uuid, 'ORG_REPORTING', '${l.id}'::uuid, n.id, '${key}-' || row_number() OVER (),
                '${key} ' || row_number() OVER (), now() - interval '500 days', now()
           FROM hierarchy_nodes n CROSS JOIN generate_series(1, ${per}) WHERE n.${own.replace(' AND ', ' AND n.')} AND ${above}`,
      );
      above = `n.level_id = '${l.id}'::uuid`;
    }
    await sql('ANALYZE hierarchy_nodes');
    await withTenantTx(app, t, (tx) => closureRebuildTree(tx, t, 'ORG_REPORTING'), { timeoutMs: 300_000 });
    // the rebuild wrote the history from today on; the facts need it from before their first day
    await sql(`DELETE FROM hierarchy_closure_history WHERE ${own}`);
    await sql(
      `INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
       SELECT tenant_id, tree_key, ancestor_id, descendant_id, depth, current_date - 500 FROM hierarchy_closure WHERE ${own}`,
    );
    await sql(
      `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
       SELECT gen_random_uuid(), '${t}'::uuid, 'FG-' || g, 'Person ' || g, '6' || lpad(g::text, 9, '0'), now()
         FROM generate_series(1, ${N}) g`,
    );
    await sql(
      `WITH b AS (SELECT n.id, row_number() OVER (ORDER BY md5(n.code)) AS rn FROM hierarchy_nodes n WHERE n.tenant_id = '${t}'::uuid AND ${above}),
            u AS (SELECT id, row_number() OVER (ORDER BY employee_code) AS rn FROM users
                   WHERE tenant_id = '${t}'::uuid AND employee_code LIKE 'FG-%')
       INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
       SELECT gen_random_uuid(), '${t}'::uuid, 'ORG_REPORTING', b.id, u.id, true, current_date - 500 FROM b JOIN u USING (rn)`,
    );
    await sql(
      `INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, working_day, attended_days,
         planned_visits, planned_to_date, completed_visits, completed_planned_visits, unplanned_visits, productive_visits,
         missed_visits, pending_visits, distance_km, half_days, absent_days, leave_days, late_days, early_exit_days,
         late_minutes, worked_minutes, worked_off_days, expected_minutes, tracked_minutes, dyn)
       SELECT '${t}'::uuid, a.user_id, d::date, 'LIVE', a.node_id, 1, 1, 10, 10, 8, 7, 1, 5, 2, 1, 23.417, 0, 0, 0, 0, 0, 0, 480, 0, 540, 500,
              '{"field:orderValue":1234.5,"field:collectionAmount":500,"outcome:ORDER":3}'::jsonb
         FROM node_user_assignments a
        CROSS JOIN generate_series(current_date - ${DAYS}, current_date - 1, interval '1 day') d
        WHERE a.tenant_id = '${t}'::uuid AND a.tree_key = 'ORG_REPORTING' AND a.is_primary`,
    );
    const p = await h.owner.planningPeriod.create({
      data: { tenantId: t, kind: 'MONTH', startDate: D(month.from), endDate: D(month.to) },
    });
    await sql(
      `INSERT INTO kpi_period_facts (id, tenant_id, period_id, user_id, org_node_id, coverage_due, coverage_visited, coverage_planned)
       SELECT gen_random_uuid(), '${t}'::uuid, '${p.id}'::uuid, a.user_id, a.node_id, 10, 7, 8 FROM node_user_assignments a
        WHERE a.tenant_id = '${t}'::uuid AND a.tree_key = 'ORG_REPORTING' AND a.is_primary`,
    );
    await h.owner.kpiPeriodCalculated.create({ data: { tenantId: t, periodId: p.id } });
    for (const table of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
      await sql(`DELETE FROM ${table} WHERE tenant_id = '${t}'::uuid`);
    return top;
  };

  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
    const T = await seedTestTenant(h, 'P11FG');
    const others = [];
    for (let i = 1; i < ORGS; i++) others.push(await seedTestTenant(h, `P11FG${i}`));
    const last = addDays(`${T.today.slice(0, 8)}01`, -1);
    month = { from: `${last.slice(0, 8)}01`, to: last };
    const t0 = performance.now();
    root = await build(T);
    for (const x of others) await build(x);
    for (const table of [
      'kpi_daily_facts',
      'kpi_period_facts',
      'hierarchy_closure',
      'hierarchy_closure_history',
      'node_user_assignments',
      'users',
    ])
      await h.owner.$executeRawUnsafe(`ANALYZE ${table}`);
    area = (await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: T.tenantId, code: 'AREA-1' } })).id;
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: T.tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId: area,
        userId: T.managerId,
        isPrimary: true,
        effectiveFrom: D('2025-01-01'),
      },
    });
    log(`built in ${Math.round(performance.now() - t0)} ms, ${await h.owner.kpiDailyFact.count()} fact rows`);
    admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const { mobile } = await h.owner.user.findUniqueOrThrow({ where: { id: T.managerId } });
    manager = await webLogin(h, T.code, mobile, DEMO_PASSWORD);
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T.tenantId } });
  }, 1_800_000);
  afterAll(async () => {
    log(`p95 of ${RUNS} (ms, N=${N}, days=${DAYS}, organizations=${ORGS}): ${JSON.stringify(times)}`);
    await app?.$disconnect();
    await h?.close();
  });

  const p95 = async (name: string, limit: number, run: () => Promise<{ status: number; body: unknown }>) => {
    const ms: number[] = [];
    for (let i = -2; i < RUNS; i++) {
      const t0 = performance.now();
      const r = await run();
      expect(r.status, JSON.stringify(r.body).slice(0, 500)).toBe(200);
      if (i >= 0) ms.push(performance.now() - t0);
    }
    ms.sort((a, b) => a - b);
    times[name] = Math.round(ms[Math.ceil(ms.length * 0.95) - 1]!);
    log(`${name}: median ${Math.round(ms[Math.floor(ms.length / 2)]!)}, p95 ${times[name]}, limit ${limit}`);
    expect(times[name]).toBeLessThanOrEqual(limit);
  };
  const post = (s: WebSession, route: string, body: object) =>
    h.http().post(`/api/v1/kpis/${route}`).set(s.headers).send(body);
  const ORG = { kind: 'ORG' };

  it('values: 10 figures of the whole organization in one month ≤ 500 ms', async () => {
    const r = await post(admin, 'values', { subject: ORG, codes: CODES, period: month });
    const items = r.body.data?.items as { code: string; value: string | null }[];
    expect(items?.map((i) => i.code).sort(), JSON.stringify(r.body).slice(0, 800)).toEqual([...CODES].sort());
    expect(items.filter((i) => i.value === null)).toEqual([]);
    await p95('values', ceiling('KPI_VALUES', 500), () =>
      post(admin, 'values', { subject: ORG, codes: CODES, period: month }),
    );
  });

  it('values: the same for 12 months with a point per month ≤ 1.5 s', async () => {
    const period = { from: addDays(month.to, -364), to: month.to };
    await p95('values12', ceiling('KPI_VALUES_12', 1_500), () =>
      post(admin, 'values', { subject: ORG, codes: CODES, period, bucket: 'MONTH' }),
    );
  });

  it('breakdown over 100 child nodes in one month ≤ 1 s', async () => {
    const body = { subject: { kind: 'NODE', id: root }, codes: CODES, period: month, by: 'CHILD_NODES', pageSize: 100 };
    const r = await post(admin, 'breakdown', body);
    expect(r.body.data?.rows?.length, JSON.stringify(r.body).slice(0, 500)).toBe(100);
    await p95('breakdown', ceiling('KPI_BREAKDOWN', 1_000), () => post(admin, 'breakdown', body));
    await p95('topNodes', ceiling('KPI_BREAKDOWN', 1_000), () => post(admin, 'breakdown', { ...body, subject: ORG }));
  });

  it('all people of the organization, a page of 100 (no limit in the contract: the time is only printed)', async () => {
    const body = { subject: ORG, codes: CODES, period: month, by: 'PEOPLE', pageSize: 100 };
    await p95('allPeople', ceiling('KPI_ALL_PEOPLE', 600_000), () => post(admin, 'breakdown', body));
  });

  it('a manager of one area: values and the people of the area', async () => {
    const subject = { kind: 'NODE', id: area };
    const codes = ['planned_visits', 'completed_visits', 'visit_adherence_pct'];
    await p95('managerValues', ceiling('KPI_VALUES', 500), () =>
      post(manager, 'values', { subject, codes, period: month }),
    );
    await p95('managerPeople', ceiling('KPI_BREAKDOWN', 1_000), () =>
      post(manager, 'breakdown', {
        subject,
        codes,
        period: month,
        by: 'PEOPLE',
        sort: { by: 'VALUE', code: codes[1], dir: 'DESC' },
      }),
    );
  });

  it('filter options of every kind with a search ≤ 300 ms', async () => {
    for (const [who, s] of [
      ['admin', admin],
      ['manager', manager],
    ] as const)
      for (const kind of ['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE'])
        await p95(`options ${who} ${kind}`, ceiling('FILTER_OPTIONS', 300), () =>
          h
            .http()
            .get('/api/v1/insights/filter-options')
            .query({ for: 'KPI', key: 'planned_visits,visit_adherence_pct', kind, q: '12' })
            .set(s.headers),
        );
  });
});
