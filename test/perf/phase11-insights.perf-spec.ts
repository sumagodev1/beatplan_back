import { vi } from 'vitest';
import { ROLE_TEMPLATES } from '../../prisma/seed-rbac.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { addFixViewer, buildKpiFix, FIX, FIX_MANAGER_KEYS, type KpiFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  platformLogin,
  webLogin,
  wizardPayload,
} from '../support/harness.js';

/**
 * PHASE11_CONTRACT §11.1, B10: the parts that are new in B10 and the map of the table to the specs that measure it.
 * Every other row of §11.1 is measured by its own spec (see `SPECS` below); B10 runs them all again in the quiet window
 * (`npm run test:perf`), this file first.
 *
 * 1. Target shortfall (§8.6) at 08:00: N people with a share of one week target of their node, half of them behind; one
 *    look writes one notice for each person behind, one for their manager, one for the node. A run stops after its
 *    budget (`BUDGET_MS`) and the next run goes on: every run stays within the budget and some slack, the whole within
 *    the ceiling, a look after that writes nothing.
 * 2. RPT-19 and RPT-20 (§4.4) over ORGS organizations with 400 days of usage: first page ≤ 2 s (p95), like a standard
 *    report.
 *
 * Sizes: PERF_SHORTFALL_PEOPLE (default 5 000; beside them PERF_SHORTFALL_STANDARD people of the standard roles
 * FIELD_EMPLOYEE and TEAM_LEADER at the node, default half as many), PERF_PLATFORM_ORGS (default 1 000), PERF_RUNS (default 20). The light
 * run: PERF_SHORTFALL_PEOPLE=300 PERF_PLATFORM_ORGS=30 PERF_RUNS=5.
 */
const PEOPLE = Number(process.env.PERF_SHORTFALL_PEOPLE ?? 5_000);
/** people of the standard roles beside them at the node (no target key) */
const STANDARD = Number(process.env.PERF_SHORTFALL_STANDARD ?? Math.ceil(PEOPLE / 2));
const ORGS = Number(process.env.PERF_PLATFORM_ORGS ?? 1_000);
const USAGE_DAYS = 400;
const RUNS = Number(process.env.PERF_RUNS ?? 20);
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
const D = (day: string) => new Date(`${day}T00:00:00.000Z`);

/** Which spec measures each row of §11.1 (B10 runs them all again; this list is printed with the results). */
export const SPECS: Record<string, string> = {
  '/kpis/values 10 KPIs 1 month ≤ 500 ms; 12 months ≤ 1.5 s; breakdown 100 nodes ≤ 1 s; filter options ≤ 300 ms':
    'phase11-figures.perf-spec.ts (+ phase11-figures-long)',
  'dashboard of 10 widgets ≤ 2.5 s; /mobile/dashboard ≤ 300 ms': 'phase11-dashboards.perf-spec.ts',
  'standard report first page with totals ≤ 2 s': 'phase11-reports.perf-spec.ts',
  'marks 5 000 × 2 days ≤ 60 s; triggers on a push of 100 ≤ +10 %': 'phase11-kpi-facts.perf-spec.ts',
  'week closure of 5 000 with the CLOSED copy ≤ +25 % of Phase 10': 'phase8-planning.perf-spec.ts',
  'restructure of 10 000 nodes ≤ +25 % of Phase 10': 'hierarchy-10k-restructure.perf-spec.ts',
  '1 000 000 rows CSV ≤ 10 min, XLSX ≤ 15 min, memory ≤ 256 MB; PDF 10 000 ≤ 60 s': 'phase11-exports.perf-spec.ts',
  'calendar and map; day close; backfill; period facts; hand-over':
    'phase11-calendar-map, phase11-day-close, phase11-kpi-backfill, phase11-period-facts, phase11-handover',
  'target shortfall at 08:00; RPT-19 / RPT-20': 'phase11-insights.perf-spec.ts (this file)',
};

describeDb(`Phase 11 stress — B10: shortfall of ${PEOPLE} people, platform reports over ${ORGS} organizations`, () => {
  let h: Harness;
  const times: Record<string, number> = {};
  const log = (s: string) => process.stdout.write(`[perf] phase11 insights ${s}\n`);

  beforeAll(async () => {
    h = await createHarness();
    log(`rows of §11.1 and their specs: ${JSON.stringify(SPECS)}`);
  }, 120_000);
  afterAll(async () => {
    vi.useRealTimers();
    log(`times (ms): ${JSON.stringify(times)}`);
    await h?.close();
  });

  describe('target shortfall', () => {
    let f: KpiFix;
    let gs = '';

    beforeAll(async () => {
      const t0 = performance.now();
      f = await buildKpiFix(
        h,
        'KPF',
        (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
        async (s, m, path, body) =>
          h
            .http()
            [m](`/api/v1${path}`)
            .set({ ...s.headers, 'Idempotency-Key': crypto.randomUUID() })
            .send(body),
      );
      const T = f.tenantId;
      const o = h.owner;
      const node = await h
        .http()
        .post('/api/v1/admin/hierarchy/nodes')
        .set({ ...f.session.headers, 'Idempotency-Key': crypto.randomUUID() })
        .send({ treeKey: 'ORG_REPORTING', parentId: f.nodes.root, code: 'PGS', name: 'PGS', reason: 'perf' });
      expect(node.status, JSON.stringify(node.body)).toBeLessThan(300);
      gs = node.body.data.id as string;
      await o.$executeRaw`UPDATE hierarchy_closure_history SET valid_from = '2026-11-01' WHERE tenant_id = ${T}::uuid`;
      const lead = await addFixViewer(h, f, {
        name: 'Perf lead',
        mobile: '9000088001',
        places: [['ORG_REPORTING', gs, '2026-11-01']],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: FIX_MANAGER_KEYS }],
      });
      const role = await o.role.create({
        data: {
          tenantId: T,
          key: 'PERF_SF_OWN',
          name: 'Perf own',
          status: 'ACTIVE',
          dataScope: 'OWN',
          permissionKeys: ['portal.org.access', 'target.record.view', 'visit.record.view', 'gps.timeline.view'],
          calculatedChannel: 'BOTH',
          confirmedChannel: 'BOTH',
        },
      });
      const sql = (q: string) => o.$executeRawUnsafe(q);
      await sql(
        `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, status, reports_to_user_id, created_at, updated_at)
         SELECT gen_random_uuid(), '${T}', 'PSF-' || g, 'Perf ' || g, '5' || lpad(g::text, 9, '0'), 'ACTIVE', '${lead}',
                '2026-01-01', now()
           FROM generate_series(1, ${PEOPLE}) g`,
      );
      const mine = `tenant_id = '${T}' AND employee_code LIKE 'PSF-%'`;
      await sql(
        `INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
         SELECT gen_random_uuid(), '${T}', 'ORG_REPORTING', '${gs}', id, true, DATE '2026-11-01' FROM users WHERE ${mine}`,
      );
      await sql(`INSERT INTO user_roles (id, tenant_id, user_id, role_id)
         SELECT gen_random_uuid(), '${T}', id, '${role.id}' FROM users WHERE ${mine}`);
      // beside them at the node, people of the standard roles FIELD_EMPLOYEE and TEAM_LEADER: no share, no target key
      const std = await Promise.all(
        ['FIELD_EMPLOYEE', 'TEAM_LEADER'].map((key) => {
          const t = ROLE_TEMPLATES.find((x) => x.key === key)!;
          return o.role.create({
            data: {
              tenantId: T,
              key: `PERF_SF_${key}`,
              name: key,
              status: 'ACTIVE',
              dataScope: t.dataScope as 'OWN',
              permissionKeys: [...t.permissionKeys],
              calculatedChannel: 'BOTH',
              confirmedChannel: 'BOTH',
            },
          });
        }),
      );
      await sql(
        `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, status, reports_to_user_id, created_at, updated_at)
         SELECT gen_random_uuid(), '${T}', 'PST-' || g, 'Perf std ' || g, '4' || lpad(g::text, 9, '0'), 'ACTIVE', '${lead}',
                '2026-01-01', now()
           FROM generate_series(1, ${STANDARD}) g`,
      );
      const others = `tenant_id = '${T}' AND employee_code LIKE 'PST-%'`;
      await sql(
        `INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
         SELECT gen_random_uuid(), '${T}', 'ORG_REPORTING', '${gs}', id, true, DATE '2026-11-01' FROM users WHERE ${others}`,
      );
      await sql(`INSERT INTO user_roles (id, tenant_id, user_id, role_id)
         SELECT gen_random_uuid(), '${T}', id,
                CASE WHEN substring(employee_code from 5)::int % 2 = 0 THEN '${std[0]!.id}' ELSE '${std[1]!.id}' END::uuid
           FROM users WHERE ${others}`);
      const list = await o.masterList.findFirstOrThrow({ where: { tenantId: T, key: 'target_type' } });
      await o.masterValue.create({
        data: {
          tenantId: T,
          listId: list.id,
          code: 'PKM',
          labels: { en: 'Distance' },
          metadata: { kpiKey: 'distance_travelled', unit: 'KM' },
        },
      });
      const w = await o.workflowDefinition.findFirstOrThrow({
        where: { tenantId: T, key: 'target', isPublished: true },
      });
      const target = await o.target.create({
        data: {
          tenantId: T,
          periodId: f.periods.week,
          nodeId: gs,
          typeCode: 'PKM',
          value: PEOPLE * 100,
          status: 'PUBLISHED',
          publishedAt: D('2027-01-02'),
          workflowVersion: w.version,
        },
      });
      await sql(
        `INSERT INTO target_allocations (id, tenant_id, target_id, user_id, value)
         SELECT gen_random_uuid(), '${T}', '${target.id}', id, 100 FROM users WHERE ${mine}`,
      );
      // half the people behind (10 of 100 km), half on track (80 of 100) with 67 % of the week over
      await sql(
        `INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, distance_km, computed_at)
         SELECT '${T}', id, DATE '2027-01-04', 'LIVE', '${gs}',
                CASE WHEN substring(employee_code from 5)::int % 2 = 0 THEN 10 ELSE 80 END, now()
           FROM users WHERE ${mine}
         ON CONFLICT DO NOTHING`,
      );
      for (const t of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
        await sql(`DELETE FROM ${t} WHERE tenant_id = '${T}'`);
      await o.tenant.update({ where: { id: T }, data: { authzVersion: { increment: 1 } } });
      await sql('ANALYZE');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(FIX.now));
      log(`shortfall built in ${Math.round(performance.now() - t0)} ms`);
    }, 1_800_000);

    it('one look at 08:00: every run within its budget, the whole within the ceiling, a second look writes nothing', async () => {
      const job = h.app.get(InsightsFactsJob);
      const look = () =>
        job.runTenant(f.tenantId, { day: '2027-01-08', hhmm: '08:00', now: new Date(FIX.now), only: ['shortfall'] });
      const count = () => h.owner.targetShortfallNotice.count({ where: { tenantId: f.tenantId } });
      // the people behind (every second), their manager once for each of them, and the manager for the node (45 %)
      const expected = Math.floor(PEOPLE / 2) * 2 + 1;
      const runs: number[] = [];
      const t0 = performance.now();
      let failed = 0;
      // one run per round of the job, until the look of the day is done
      for (let i = 0; i < 50; i++) {
        const r0 = performance.now();
        const r = await look();
        runs.push(Math.round(performance.now() - r0));
        failed += (r.shortfallFailed ?? 0) + (r.stepsFailed ?? 0);
        const s = await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: f.tenantId } });
        if (s.shortfallDay) break;
      }
      const before = await count();
      // the people of the standard roles (no key that shows targets) are left out, never a failure
      expect(failed).toBe(0);
      times.shortfallTotal = Math.round(performance.now() - t0);
      times.shortfallLongestRun = Math.max(...runs);
      log(`shortfall: runs ${JSON.stringify(runs)}, notices ${before}`);
      expect(before).toBe(expected);
      expect(times.shortfallLongestRun).toBeLessThanOrEqual(ceiling('SHORTFALL_RUN', 75_000));
      expect(times.shortfallTotal).toBeLessThanOrEqual(ceiling('SHORTFALL', 600_000));
      // the look of the next day: nothing new, and quick
      const n0 = performance.now();
      await job.runTenant(f.tenantId, {
        day: '2027-01-09',
        hhmm: '08:00',
        now: new Date(FIX.now),
        only: ['shortfall'],
      });
      times.shortfallNextDay = Math.round(performance.now() - n0);
      expect(await count()).toBe(before);
      expect(
        await h.owner.outboxEvent.count({ where: { tenantId: f.tenantId, aggregateType: 'target_shortfall' } }),
      ).toBe(before);
    }, 1_800_000);
  });

  describe('platform reports', () => {
    let viewer: Awaited<ReturnType<typeof platformLogin>>;
    const industry = `PERF${ORGS}`;

    beforeAll(async () => {
      vi.useRealTimers();
      const t0 = performance.now();
      const sa = await platformLogin(h);
      viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
      const body = wizardPayload({ company: { industry } });
      const r = await h.http().post('/api/v1/platform/tenants').set(sa.headers).send(body);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const base = r.body.data.tenant.id as string;
      const sql = (q: string) => h.owner.$executeRawUnsafe(q);
      // copies of the onboarded organization with its subscription, then 400 days of usage for each
      await sql(
        `INSERT INTO tenants (id, tenant_code, name, industry, country, timezone, status, created_at, updated_at)
         SELECT gen_random_uuid(), 'PFO' || g, 'Perf org ' || g, '${industry}', country, timezone, status,
                now() - (g % 700) * interval '1 day', now()
           FROM tenants, generate_series(2, ${ORGS}) g WHERE id = '${base}'`,
      );
      await sql(
        `INSERT INTO tenant_subscriptions (id, tenant_id, plan_id, billing_cycle, status, start_date, end_date, price_amount,
           currency, levels_band, payment_status, auto_renew, created_at, updated_at)
         SELECT gen_random_uuid(), t.id, s.plan_id, s.billing_cycle, s.status, s.start_date, s.end_date, s.price_amount,
                s.currency, s.levels_band, s.payment_status, s.auto_renew, now(), now()
           FROM tenants t CROSS JOIN tenant_subscriptions s
          WHERE t.industry = '${industry}' AND t.id <> '${base}' AND s.tenant_id = '${base}'`,
      );
      await sql(
        `INSERT INTO usage_daily (id, tenant_id, date, active_users_period, active_users_day, total_users, enabled_users,
           active_sessions, active_devices, hierarchy_depth, storage_mb, sync_operations, completed_visits, period_start)
         SELECT gen_random_uuid(), t.id, current_date - g, 40, 25, 60, 55, 3, 30, 5, 800, 900, 120, current_date - g
           FROM tenants t, generate_series(1, ${USAGE_DAYS}) g WHERE t.industry = '${industry}'
         ON CONFLICT DO NOTHING`,
      );
      await sql('ANALYZE tenants');
      await sql('ANALYZE tenant_subscriptions');
      await sql('ANALYZE usage_daily');
      log(`platform built in ${Math.round(performance.now() - t0)} ms`);
    }, 1_800_000);

    const p95 = async (name: string, limit: number, path: string) => {
      const ms: number[] = [];
      for (let i = -2; i < RUNS; i++) {
        const t0 = performance.now();
        const r = await h.http().get(`/api/v1/platform/reports${path}`).set(viewer.headers);
        expect(r.status, JSON.stringify(r.body).slice(0, 500)).toBe(200);
        if (i >= 0) ms.push(performance.now() - t0);
      }
      ms.sort((a, b) => a - b);
      times[name] = Math.round(ms[Math.ceil(ms.length * 0.95) - 1]!);
      log(`${name}: median ${Math.round(ms[Math.floor(ms.length / 2)]!)}, p95 ${times[name]}, limit ${limit}`);
      expect(times[name]).toBeLessThanOrEqual(limit);
    };

    it('RPT-19, first page with totals, 30 days and 366 days ≤ 2 s', async () => {
      await p95('rpt19', ceiling('PLATFORM_REPORT', 2_000), `/rpt-19?industry=${industry}`);
      const to = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      // the longest period a report takes: 366 days
      const from = new Date(Date.now() - 366 * 86_400_000).toISOString().slice(0, 10);
      await p95('rpt19long', ceiling('PLATFORM_REPORT', 2_000), `/rpt-19?industry=${industry}&from=${from}&to=${to}`);
    });

    it('RPT-20, first page ≤ 2 s', async () => {
      // RPT-20 has no industry filter: every organization of the platform
      await p95('rpt20', ceiling('PLATFORM_REPORT', 2_000), '/rpt-20');
    });
  });
});
