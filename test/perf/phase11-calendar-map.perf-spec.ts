import { existsSync, writeFileSync } from 'node:fs';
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
const DAYS = Number(process.env.PERF_DAYS ?? 60);
/** Days of history of the raw records (visits, plan items, tasks): at least 40 (review of the speed, point 8). */
const HISTORY = Math.max(40, Number(process.env.PERF_HISTORY_DAYS ?? 40));
/** Beats of 10 customers, one per person (review M3: at least 5 000). */
const BEATS = Number(process.env.PERF_BEATS ?? 5_000);
/** Measuring starts only once this file exists (the quiet window); the data is loaded before. */
const WAIT_FOR = process.env.PERF_WAIT_FOR ?? '';
/** Written once the data is loaded: the runner gives its slot back before the wait */
const LOADED = process.env.PERF_LOADED ?? '';
/**
 * Tables the map and calendar read raw: no ANALYZE and no autovacuum on them until the first measurement is done, so it
 * runs with the statistics of before the data (review of a9228f67).
 */
const RAW_TABLES = [
  'customers',
  'visits',
  'plans',
  'plan_items',
  'tasks',
  'beats',
  'beat_customers',
  'beat_assignments',
  'geofences',
];
const RUNS = Number(process.env.PERF_RUNS ?? 20);
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
const D = (day: string) => new Date(`${day}T00:00:00Z`);
const CALENDAR_LAYERS = 'planned_visits,completed_visits,pending_visits,tasks,leave,attendance';
const MAP_LAYERS = 'customers,visits_planned,visits_completed,visits_pending,territories,beats,geofences';

/**
 * PHASE11_CONTRACT §7.1 / §7.2 (B9, review of 5828ac4): the calendar of a node over 42 days with every layer — which
 * asks whether people out of scope worked (`hiddenPeople`, a yes/no) — as the organization's admin and as a
 * manager without the whole-organization right, and the map with every layer. 5 000 people (Root > 100 areas > 10
 * teams > 49 places, one person on each of the first 5 000 places), DAYS days of facts, 10 customers per person and
 * HISTORY (≥ 40) days of raw records: 8 completed visits, 10 plan items (8 done, 1 missed, 1 pending; planned from today
 * on, 6 days ahead) and 5 tasks a day per person (about 1.6 M visits, 2.3 M plan items, 1.2 M tasks for 5 000), BEATS
 * (≥ 5 000, review M3) beats of 10 customers, one per person (the map draws at most 2 000), 1 000 geofences. p95 of 20
 * requests after two not counted; the limit is the one of the other insight routes (breakdown, 1 s).
 */
describeDb(`Phase 11 stress — calendar and map of ${N} people`, () => {
  let h: Harness;
  let app: PrismaClient;
  let admin: WebSession;
  let manager: WebSession;
  /** Signs in again (after the wait for the quiet window the sessions may have run out) */
  let signIn: () => Promise<void> = () => Promise.resolve();
  let root = '';
  let area = '';
  let today: IsoDay;
  let yesterday: IsoDay;
  const times: Record<string, number> = {};
  const log = (s: string) => process.stdout.write(`[perf] phase11 calendar/map ${s}\n`);

  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
    const T = await seedTestTenant(h, 'P11CM');
    const t = T.tenantId;
    today = T.today;
    yesterday = addDays(today, -1);
    root = T.nodeIds.ORG_REPORTING!.root!;
    const sql = (q: string, ...v: unknown[]) => h.owner.$executeRawUnsafe(q, ...v);
    const own = `tenant_id = '${t}'::uuid AND tree_key = 'ORG_REPORTING'`;
    for (const table of RAW_TABLES) await sql(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
    const t0 = performance.now();
    for (const table of [
      'node_user_assignments',
      'hierarchy_closure_history',
      'hierarchy_closure',
      'hierarchy_node_history',
    ])
      await sql(`DELETE FROM ${table} WHERE ${own}`);
    await sql(`UPDATE hierarchy_nodes SET parent_id = NULL WHERE ${own}`);
    await sql(`DELETE FROM hierarchy_nodes WHERE ${own} AND id <> '${root}'::uuid`);
    await h.owner.tenant.update({ where: { id: t }, data: { maxHierarchyLevels: 10 } });
    await h.owner.hierarchyLevel.deleteMany({
      where: { tenantId: t, treeKey: 'ORG_REPORTING', levelOrder: { gt: 10 } },
    });
    let above = `n.id = '${root}'::uuid`;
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
    await sql(`DELETE FROM hierarchy_closure_history WHERE ${own}`);
    await sql(
      `INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
       SELECT tenant_id, tree_key, ancestor_id, descendant_id, depth, current_date - 500 FROM hierarchy_closure WHERE ${own}`,
    );
    await sql(
      `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
       SELECT gen_random_uuid(), '${t}'::uuid, 'CM-' || g, 'Person ' || g, '6' || lpad(g::text, 9, '0'), now()
         FROM generate_series(1, ${N}) g`,
    );
    await sql(
      `WITH b AS (SELECT n.id, row_number() OVER (ORDER BY md5(n.code)) AS rn FROM hierarchy_nodes n WHERE n.tenant_id = '${t}'::uuid AND ${above}),
            u AS (SELECT id, row_number() OVER (ORDER BY employee_code) AS rn FROM users
                   WHERE tenant_id = '${t}'::uuid AND employee_code LIKE 'CM-%')
       INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
       SELECT gen_random_uuid(), '${t}'::uuid, 'ORG_REPORTING', b.id, u.id, true, current_date - 500 FROM b JOIN u USING (rn)`,
    );
    await sql(
      `INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, working_day, attended_days,
         planned_visits, planned_to_date, completed_visits, completed_planned_visits, unplanned_visits, productive_visits,
         missed_visits, pending_visits, distance_km, half_days, absent_days, leave_days, late_days, early_exit_days,
         late_minutes, worked_minutes, worked_off_days, expected_minutes, tracked_minutes, dyn)
       SELECT '${t}'::uuid, a.user_id, d::date, 'LIVE', a.node_id, 1, 1, 10, 10, 8, 7, 1, 5, 2, 1, 23.417, 0, 0, 0, 0, 0, 0, 480, 0, 540, 500, '{}'::jsonb
         FROM node_user_assignments a
        CROSS JOIN generate_series(current_date - ${DAYS}, current_date - 1, interval '1 day') d
        WHERE a.tenant_id = '${t}'::uuid AND a.tree_key = 'ORG_REPORTING' AND a.is_primary`,
    );
    // 10 customers per person around Nashik, 8 completed visits of yesterday per person (check-in beside the customer)
    await sql(
      `INSERT INTO customers (id, tenant_id, code, name, lat, lng, assigned_user_id, updated_at)
       SELECT gen_random_uuid(), '${t}'::uuid, 'CMC-' || u.employee_code || '-' || g, 'Customer ' || u.employee_code || '-' || g,
              19.8 + random() * 0.6, 73.6 + random() * 0.6, u.id, now()
         FROM users u CROSS JOIN generate_series(1, 10) g WHERE u.tenant_id = '${t}'::uuid AND u.employee_code LIKE 'CM-%'`,
    );
    const state = (key: string, categories: string) =>
      `(SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.tenant_id = '${t}'::uuid AND wd.key = '${key}' AND s ->> 'category' IN (${categories})
         ORDER BY wd.version DESC, s ->> 'code' LIMIT 1)`;
    const people = `SELECT id, assigned_user_id, lat, lng, row_number() OVER (PARTITION BY assigned_user_id ORDER BY code) AS k
                      FROM customers WHERE tenant_id = '${t}'::uuid AND code LIKE 'CMC-%'`;
    // HISTORY days of completed visits, 8 a day per person (check-in beside the customer)
    await sql(
      `WITH w AS ${state('visit', "'DONE'")}, c AS (${people})
       INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, status, workflow_version, check_in_lat, check_in_lng, completed_at)
       SELECT gen_random_uuid(), '${t}'::uuid, c.id, c.assigned_user_id, d::date, w.code, w.version, c.lat + 0.0003, c.lng + 0.0003,
              d::date + time '08:00'
         FROM c CROSS JOIN w CROSS JOIN generate_series(current_date - ${HISTORY}, current_date - 1, interval '1 day') d
        WHERE c.k <= 8`,
    );
    // one weekly plan in force per person; 10 plan items a day from HISTORY days ago to 6 days ahead
    const period = await h.owner.planningPeriod.create({
      data: { tenantId: t, kind: 'WEEK', startDate: D('2020-01-06'), endDate: D('2020-01-12') },
    });
    await sql(
      `WITH w AS ${state('plan', "'IN_PROGRESS', 'DONE'")}
       INSERT INTO plans (id, tenant_id, period_id, kind, status, workflow_version, owner_user_id, origin)
       SELECT md5(u.id::text || '${period.id}')::uuid, '${t}'::uuid, '${period.id}'::uuid, 'WEEK', w.code, w.version, u.id, 'OWN'
         FROM users u CROSS JOIN w WHERE u.tenant_id = '${t}'::uuid AND u.employee_code LIKE 'CM-%'`,
    );
    await sql(
      // the plan's id follows from the person: no join that needs statistics (the raw tables get none before measuring)
      `WITH c AS (${people})
       INSERT INTO plan_items (id, tenant_id, plan_id, item_type, user_id, customer_id, date, sequence, state)
       SELECT gen_random_uuid(), '${t}'::uuid, md5(c.assigned_user_id::text || '${period.id}')::uuid, 'VISIT', c.assigned_user_id, c.id, d::date, c.k,
              CASE WHEN d::date >= current_date THEN 'PLANNED' WHEN c.k <= 8 THEN 'EXECUTED' WHEN c.k = 9 THEN 'MISSED' ELSE 'PENDING' END
         FROM c CROSS JOIN generate_series(current_date - ${HISTORY}, current_date + 6, interval '1 day') d`,
    );
    // 5 tasks a day per person, done before today, open from today on
    await sql(
      `WITH done AS ${state('task', "'DONE'")}, open AS ${state('task', "'OPEN', 'IN_PROGRESS'")}
       INSERT INTO tasks (id, tenant_id, batch_id, title, category_code, due_at, assignee_user_id, status, workflow_version)
       SELECT gen_random_uuid(), '${t}'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 'Task ' || g, 'GENERAL',
              d::date + time '06:00', u.id,
              CASE WHEN d::date < current_date THEN done.code ELSE COALESCE(open.code, done.code) END,
              CASE WHEN d::date < current_date THEN done.version ELSE COALESCE(open.version, done.version) END
         FROM users u CROSS JOIN done LEFT JOIN open ON TRUE
        CROSS JOIN generate_series(current_date - ${HISTORY}, current_date + 6, interval '1 day') d
        CROSS JOIN generate_series(1, 5) g
        WHERE u.tenant_id = '${t}'::uuid AND u.employee_code LIKE 'CM-%'`,
    );
    log(
      `raw records: ${JSON.stringify(
        await h.owner.$queryRawUnsafe(
          `SELECT (SELECT count(*) FROM visits WHERE tenant_id = '${t}'::uuid)::int AS visits,
                  (SELECT count(*) FROM plan_items WHERE tenant_id = '${t}'::uuid)::int AS plan_items,
                  (SELECT count(*) FROM tasks WHERE tenant_id = '${t}'::uuid)::int AS tasks`,
        ),
      )}`,
    );
    await sql(
      `INSERT INTO beats (id, tenant_id, code, name) SELECT gen_random_uuid(), '${t}'::uuid, 'CMB-' || g, 'Beat ' || g FROM generate_series(1, ${BEATS}) g`,
    );
    await sql(
      `WITH b AS (SELECT id, row_number() OVER (ORDER BY code) AS rn FROM beats WHERE tenant_id = '${t}'::uuid AND code LIKE 'CMB-%'),
            u AS (SELECT id, row_number() OVER (ORDER BY employee_code) AS rn FROM users WHERE tenant_id = '${t}'::uuid AND employee_code LIKE 'CM-%')
       INSERT INTO beat_assignments (id, tenant_id, beat_id, kind, user_id, effective_from)
       SELECT gen_random_uuid(), '${t}'::uuid, b.id, 'USER', u.id, current_date - 100 FROM b JOIN u ON u.rn = (b.rn - 1) % ${N} + 1`,
    );
    await sql(
      `INSERT INTO beat_customers (id, tenant_id, beat_id, customer_id, sequence)
       SELECT gen_random_uuid(), '${t}'::uuid, ba.beat_id, c.id, row_number() OVER (PARTITION BY ba.beat_id ORDER BY c.code)
         FROM beat_assignments ba JOIN customers c ON c.tenant_id = '${t}'::uuid AND c.assigned_user_id = ba.user_id
        WHERE ba.tenant_id = '${t}'::uuid`,
    );
    await sql(
      `INSERT INTO geofences (id, tenant_id, code, name, shape, center_lat, center_lng, radius_m, min_lat, min_lng, max_lat, max_lng)
       SELECT gen_random_uuid(), '${t}'::uuid, 'CMG-' || g, 'Fence ' || g, 'CIRCLE', 19.8 + (g % 60) * 0.01, 73.6 + (g / 60) * 0.03,
              150, 19.799 + (g % 60) * 0.01, 73.599 + (g / 60) * 0.03, 19.801 + (g % 60) * 0.01, 73.601 + (g / 60) * 0.03
         FROM generate_series(1, 1000) g`,
    );
    for (const table of [
      'kpi_daily_facts',
      'hierarchy_closure',
      'hierarchy_closure_history',
      'node_user_assignments',
      'users',
    ])
      await sql(`ANALYZE ${table}`);
    for (const table of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
      await sql(`DELETE FROM ${table} WHERE tenant_id = '${t}'::uuid`);
    area = (await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: t, code: 'AREA-1' } })).id;
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: t,
        treeKey: 'ORG_REPORTING',
        nodeId: area,
        userId: T.managerId,
        isPrimary: true,
        effectiveFrom: D('2025-01-01'),
      },
    });
    log(`built in ${Math.round(performance.now() - t0)} ms`);
    const { mobile } = await h.owner.user.findUniqueOrThrow({ where: { id: T.managerId } });
    signIn = async () => {
      admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      manager = await webLogin(h, T.code, mobile, DEMO_PASSWORD);
    };
    await signIn();
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: t } });
  }, 1_800_000);
  afterAll(async () => {
    log(`p95 of ${RUNS} (ms, N=${N}, days=${DAYS}): ${JSON.stringify(times)}`);
    for (const table of RAW_TABLES) await h?.owner.$executeRawUnsafe(`ALTER TABLE ${table} RESET (autovacuum_enabled)`);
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
  const get = (s: WebSession, path: string, q: Record<string, string>) =>
    h.http().get(`/api/v1/insights/${path}`).query(q).set(s.headers);
  /** 42 days: five weeks before today, today and six days ahead (tasks from today on). */
  const range = () => ({ from: addDays(today, -35), to: addDays(today, 6) });

  it('without fresh statistics (none since the data was loaded): the map with every layer and the node calendar ≤ 1 s', async () => {
    if (LOADED) writeFileSync(LOADED, new Date().toISOString());
    if (WAIT_FOR) {
      log(`loaded; waiting for ${WAIT_FOR}`);
      while (!existsSync(WAIT_FOR)) await new Promise((r) => setTimeout(r, 5_000));
      log('measuring');
      await signIn();
    }
    const q = { date: yesterday, layers: MAP_LAYERS };
    await p95('mapAdminNoStats', ceiling('MAP', 1_000), () => get(admin, 'map', q));
    await p95('mapAdminCustomersNoStats', ceiling('MAP', 1_000), () =>
      get(admin, 'map', { date: yesterday, layers: 'customers' }),
    );
    await p95('calendarAdminNoStats', ceiling('CALENDAR', 1_000), () =>
      get(admin, 'calendar', { nodeId: root, layers: CALENDAR_LAYERS, ...range() }),
    );
    for (const table of RAW_TABLES) {
      await h.owner.$executeRawUnsafe(`ANALYZE ${table}`);
      await h.owner.$executeRawUnsafe(`ALTER TABLE ${table} RESET (autovacuum_enabled)`);
    }
  }, 7_200_000);

  it('the calendar of the root node, 42 days, every layer, as the admin ≤ 1 s', async () => {
    const q = { nodeId: root, layers: CALENDAR_LAYERS, ...range() };
    const r = await get(admin, 'calendar', q);
    log(
      `admin calendar: ${r.body.data?.days?.length} days, layers ${JSON.stringify(r.body.data?.layers)}, omitted ${JSON.stringify(r.body.data?.omitted)}`,
    );
    await p95('calendarAdmin', ceiling('CALENDAR', 1_000), () => get(admin, 'calendar', q));
  });

  it('the calendar of an area, 42 days, every layer, as a manager without the whole-organization right ≤ 1 s', async () => {
    const q = { nodeId: area, layers: CALENDAR_LAYERS, ...range() };
    const r = await get(manager, 'calendar', q);
    log(
      `manager calendar: layers ${JSON.stringify(r.body.data?.layers)}, omitted ${JSON.stringify(r.body.data?.omitted)}, hiddenPeople ${r.body.data?.hiddenPeople ?? false}`,
    );
    await p95('calendarManager', ceiling('CALENDAR', 1_000), () => get(manager, 'calendar', q));
  });

  it('the map of yesterday with every layer, as the admin and as the manager ≤ 1 s', async () => {
    const q = { date: yesterday, layers: MAP_LAYERS };
    const r = await get(admin, 'map', q);
    log(
      `admin map: ${JSON.stringify((r.body.data?.layers as { layer: string; total: number; clusters?: unknown[] }[] | undefined)?.map((l) => [l.layer, l.total, l.clusters?.length ?? 0]))}`,
    );
    await p95('mapAdmin', ceiling('MAP', 1_000), () => get(admin, 'map', q));
    await p95('mapAdminNode', ceiling('MAP', 1_000), () => get(admin, 'map', { ...q, nodeId: area }));
    await p95('mapManager', ceiling('MAP', 1_000), () => get(manager, 'map', { ...q, nodeId: area }));
  });
});
