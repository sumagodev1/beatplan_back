import pg from 'pg';
import { inject } from 'vitest';
import { addDays } from '../../src/common/dates.js';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const N = Number(process.env.PERF_PERIOD_PEOPLE ?? 5_000);
const PER = Number(process.env.PERF_PERIOD_CUSTOMERS_PER_PERSON ?? 20);
/** §2.6: no transaction of the facts job longer than about a second (2 s allowed for a busy laptop) */
const TX_CEILING_MS = Number(process.env.PERF_KPI_LONGEST_TX_CEILING_MS ?? 2_000);
const D = (d: string) => new Date(`${d}T00:00:00.000Z`);

/**
 * Review P11-B43: the first run after the end of a period keeps its inputs, then writes block by block. At that moment
 * the kept inputs of the new period have no statistics (autovacuum has not seen them); the first block once took
 * 17–28 s in one write transaction with 5 000 people and 100 000 customers.
 */
describeDb(`Phase 11 stress — period step right after the end of a week (${N} people × ${PER} customers)`, () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let T = '';
  let c: pg.Client;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P11PF');
    T = A.tenantId;
    c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    // nothing started by hand runs on after the spec
    await c.query("SET statement_timeout = '120s'");
    await c.query('SET session_replication_role = replica');
    await c.query(
      `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, reports_to_user_id, updated_at)
       SELECT gen_random_uuid(), $1, 'PF-' || g, 'Perf ' || g, '6' || lpad(g::text, 9, '0'), $2, now()
         FROM generate_series(1, ${N}) g`,
      [T, A.managerId],
    );
    await c.query(
      `INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
       SELECT gen_random_uuid(), $1, 'ORG_REPORTING', $2, id, true, DATE '2026-01-01'
         FROM users WHERE tenant_id = $1 AND employee_code LIKE 'PF-%'`,
      [T, A.nodeIds.ORG_REPORTING!.team],
    );
    await c.query(
      `INSERT INTO customers (id, tenant_id, code, name, status, assigned_user_id, source, visit_every_days, created_at, updated_at)
       SELECT gen_random_uuid(), $1, 'PFC-' || u.employee_code || '-' || g, 'C ' || g, 'ACTIVE', u.id, 'SYSTEM', 14,
              '2026-01-01', now()
         FROM users u CROSS JOIN generate_series(1, ${PER}) g WHERE u.tenant_id = $1 AND u.employee_code LIKE 'PF-%'`,
      [T],
    );
    await c.query(
      `INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, valid_from)
       SELECT gen_random_uuid(), $1, id, assigned_user_id, created_at FROM customers
        WHERE tenant_id = $1 AND code LIKE 'PFC-%'`,
      [T],
    );
    await c.query(
      `INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, sequence, status, workflow_version, productive)
       SELECT gen_random_uuid(), $1, id, assigned_user_id, $2::date - (abs(hashtext(id::text || k)) % 30), 1, 'COMPLETED', 1, true
         FROM customers CROSS JOIN generate_series(1, 2) k WHERE tenant_id = $1 AND code LIKE 'PFC-%'`,
      [T, A.today],
    );
    await c.query('SET session_replication_role = DEFAULT');
    await c.query('ANALYZE');
    // the new inputs of a period stay without statistics, as right after the end of a week
    await c.query('ALTER TABLE kpi_period_inputs SET (autovacuum_enabled = off)');
    await c.query('ALTER TABLE kpi_period_facts SET (autovacuum_enabled = off)');
  }, 600_000);
  afterAll(async () => {
    await c?.query('ALTER TABLE kpi_period_inputs RESET (autovacuum_enabled)').catch(() => 0);
    await c?.query('ALTER TABLE kpi_period_facts RESET (autovacuum_enabled)').catch(() => 0);
    await c?.end();
    await h?.close();
  });

  it('the week that ended yesterday: inputs kept, then every block under the ceiling although its inputs have no statistics', async () => {
    const end = addDays(A.today, -1);
    const per = await h.owner.planningPeriod.create({
      data: { tenantId: T, kind: 'WEEK', startDate: D(addDays(end, -6)), endDate: D(end) },
    });
    const svc = h.app.get(PeriodFactsService);
    const p = h.app.get(PrismaService);
    const inTx = <X>(fn: (tx: Tx) => Promise<X>) => p.withTenant(T, fn, { timeoutMs: 120_000 });
    const blocks: [number, number][] = [];
    const t0 = performance.now();
    const rows = await svc.writePeriod(
      inTx,
      T,
      { id: per.id, kind: 'WEEK', start: addDays(end, -6), end },
      A.today,
      (ms, n) => blocks.push([n, ms]),
    );
    const total = Math.round(performance.now() - t0);
    const longest = Math.max(...blocks.map((b) => b[1]));
    const [sum] = (
      await c.query<{ due: number; visited: number }>(
        `SELECT sum(coverage_due)::int AS due, sum(coverage_visited)::int AS visited FROM kpi_period_facts WHERE period_id = $1`,
        [per.id],
      )
    ).rows;
    process.stdout.write(
      `[perf] phase11 period step after the end of a week: ${JSON.stringify({ people: N, customers: N * PER, rows, total, longest, blocks: blocks.length, first: blocks.slice(0, 4), sum })}\n`,
    );
    expect(rows).toBe(N);
    expect(sum!.due).toBeGreaterThan(0);
    expect(longest).toBeLessThan(TX_CEILING_MS);
  }, 900_000);
});
