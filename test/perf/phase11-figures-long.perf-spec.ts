import { addDays, type IsoDay } from '../../src/common/dates.js';
import { calculatedDays } from '../../src/insights/kpi/figure-period.js';
import { FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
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
/** Customers of each person, with a visit every 20 days */
const PER = Number(process.env.PERF_CUSTOMERS ?? 10);
const DAYS = 740;
const RUNS = Number(process.env.PERF_RUNS ?? 3);
const LIMIT = Number(process.env.PERF_LONG_CEILING_MS ?? 5_000);
const TEN = [
  'planned_visits',
  'completed_visits',
  'visit_adherence_pct',
  'missed_visits',
  'pending_visits',
  'productive_visit_pct',
  'distance_travelled',
  'tracking_compliance_pct',
  'unplanned_visits',
  'task_completion_pct',
];

/**
 * Long periods (PHASE11_CONTRACT §11.1, security review S1): a year of 5 000 people for the organization and for a
 * manager whose node is the whole organization, by month, week and day, with location data and comparison, and coverage
 * that is calculated from the visits (no week or month is stored). The contract gives no time for these; a request is
 * cut after 15 s, so the slowest of three must stay well below. Everybody stands on one node.
 */
describeDb(`Phase 11 stress — a year of ${N} people`, () => {
  let h: Harness;
  let today: IsoDay;
  const who: Record<string, WebSession> = {};
  const log = (s: string) => process.stdout.write(`[perf] phase11 long ${s}\n`);

  beforeAll(async () => {
    h = await createHarness();
    const A = await seedTestTenant(h, 'P11LG');
    const T = A.tenantId;
    today = A.today;
    const top = A.nodeIds.ORG_REPORTING!.root!;
    const team = A.nodeIds.ORG_REPORTING!.team!;
    const t0 = performance.now();
    // one connection: the triggers of the facts stay out of the way
    await h.owner.$transaction(
      async (tx) => {
        const sql = (q: string) => tx.$executeRawUnsafe(q);
        await sql('SET LOCAL session_replication_role = replica');
        await sql(`UPDATE hierarchy_closure_history SET valid_from = '2020-01-01' WHERE tenant_id = '${T}'`);
        await sql(`UPDATE tenants SET created_at = '2020-01-01' WHERE id = '${T}'`);
        await sql(
          `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, created_at, updated_at)
           SELECT gen_random_uuid(), '${T}', 'LG-' || g, 'Long ' || g, '6' || lpad(g::text, 9, '0'), '2020-01-01', now()
             FROM generate_series(1, ${N}) g`,
        );
        await sql(
          `INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
           SELECT gen_random_uuid(), '${T}', 'ORG_REPORTING', '${team}', id, true, DATE '2020-01-01'
             FROM users WHERE tenant_id = '${T}' AND employee_code LIKE 'LG-%'`,
        );
        await sql(`SELECT ensure_kpi_fact_partitions((DATE '${today}' - ${DAYS})::date, 26)`);
        await sql(
          `INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, planned_visits, planned_to_date,
             completed_visits, completed_planned_visits, missed_visits, distance_km, tracked_minutes, expected_minutes,
             computed_at)
           SELECT '${T}', u.id, DATE '${today}' - g, 'LIVE', '${team}', 8, 8, 7, 6, 1, 12.5, 300, 480, now()
             FROM users u, generate_series(0, ${DAYS - 1}) g WHERE u.tenant_id = '${T}' AND u.employee_code LIKE 'LG-%'
           ON CONFLICT DO NOTHING`,
        );
        await sql(
          `INSERT INTO customers (id, tenant_id, code, name, status, assigned_user_id, source, visit_every_days, created_at, updated_at)
           SELECT gen_random_uuid(), '${T}', u.employee_code || '-' || g, 'C ' || g, 'ACTIVE', u.id, 'SYSTEM', 14, '2020-01-01', now()
             FROM users u CROSS JOIN generate_series(1, ${PER}) g WHERE u.tenant_id = '${T}' AND u.employee_code LIKE 'LG-%'`,
        );
        const mine = `tenant_id = '${T}' AND code LIKE 'LG-%'`;
        await sql(
          `INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, valid_from)
           SELECT gen_random_uuid(), '${T}', id, assigned_user_id, created_at FROM customers WHERE ${mine}`,
        );
        await sql(
          `INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, sequence, status, workflow_version, productive)
           SELECT gen_random_uuid(), '${T}', id, assigned_user_id, DATE '${today}' - k * 20, 1, 'COMPLETED', 1, true
             FROM customers CROSS JOIN generate_series(1, 18) k WHERE ${mine}`,
        );
      },
      { timeout: 1_700_000, maxWait: 60_000 },
    );
    await h.owner.$executeRawUnsafe('ANALYZE');
    const role = await h.owner.role.create({
      data: {
        tenantId: T,
        key: 'LONG_LEAD',
        name: 'Long lead',
        status: 'ACTIVE',
        dataScope: 'REPORTING_SUBTREE',
        permissionKeys: FIX_MANAGER_KEYS,
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    const { passwordHash } = await h.owner.userCredential.findFirstOrThrow({ where: { tenantId: T } });
    const u = await h.owner.user.create({
      data: { tenantId: T, employeeCode: 'LEAD', name: 'Lead', mobile: '9222222201', status: 'ACTIVE' },
    });
    await h.owner.userCredential.create({ data: { tenantId: T, userId: u.id, passwordHash } });
    await h.owner.userRole.create({ data: { tenantId: T, userId: u.id, roleId: role.id } });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: T,
        treeKey: 'ORG_REPORTING',
        nodeId: top,
        userId: u.id,
        isPrimary: true,
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
      },
    });
    for (const t of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
      await h.owner.$executeRawUnsafe(`DELETE FROM ${t} WHERE tenant_id = '${T}'`);
    who.organization = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    who.manager = await webLogin(h, A.code, '9222222201', DEMO_PASSWORD);
    log(`built in ${Math.round(performance.now() - t0)} ms, ${await h.owner.kpiDailyFact.count()} fact rows`);
  }, 1_800_000);
  afterAll(async () => {
    await h?.close();
  });

  const year = () => ({ from: addDays(today, -365), to: today });
  const month = () => ({ from: addDays(today, -30), to: addDays(today, -1) });
  const byDistance = { by: 'PEOPLE', sort: { by: 'VALUE', code: 'distance_travelled', dir: 'DESC' } };
  const cases: [string, 'values' | 'breakdown', () => object][] = [
    ['10 figures of a year', 'values', () => ({ codes: TEN, period: year() })],
    ['a year by month', 'values', () => ({ codes: TEN, period: year(), bucket: 'MONTH' })],
    ['a year by week, compared', 'values', () => ({ codes: TEN, period: year(), bucket: 'WEEK', compare: 'PREVIOUS' })],
    [
      '92 days by day',
      'values',
      () => ({ codes: TEN, period: { from: addDays(today, -91), to: today }, bucket: 'DAY' }),
    ],
    ['a year of days', 'breakdown', () => ({ codes: TEN, period: year(), by: 'DAY' })],
    [
      'people of a month by distance',
      'breakdown',
      () => ({ codes: TEN, period: month(), ...byDistance, compare: 'PREVIOUS' }),
    ],
    [
      'people of a year by distance',
      'breakdown',
      () => ({ codes: TEN, period: year(), ...byDistance, compare: 'PREVIOUS' }),
    ],
    ['coverage of a year', 'values', () => ({ codes: ['coverage_pct'], period: year() })],
    // the longest ones that are answered; a longer one is 400 with this length (P11-K71)
    ...(['MONTH', 'WEEK'] as const).map((bucket): (typeof cases)[number] => [
      `coverage of ${calculatedDays(bucket, 1)} days by ${bucket.toLowerCase()}`,
      'values',
      () => ({
        codes: ['coverage_pct'],
        period: { from: addDays(today, 1 - calculatedDays(bucket, 1)), to: today },
        bucket,
      }),
    ]),
  ];
  const slow: string[] = [];
  describe.each(['organization', 'manager'])('%s', (name) => {
    it.each(cases)('%s', async (what, route, body) => {
      const ms: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const t0 = performance.now();
        const r = await h.http().post(`/api/v1/kpis/${route}`).set(who[name]!.headers).send(body());
        ms.push(Math.round(performance.now() - t0));
        if (r.status !== 200) slow.push(`${name} ${what}: ${r.status}`);
      }
      const max = Math.max(...ms);
      log(`${name}, ${what}: ${ms.join(' / ')} ms, limit ${LIMIT}`);
      expect(slow.filter((x) => x.startsWith(`${name} ${what}:`))).toEqual([]);
      expect(max).toBeLessThanOrEqual(LIMIT);
    });
  });
});
