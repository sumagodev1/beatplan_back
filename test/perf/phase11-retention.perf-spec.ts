import { monitorEventLoopDelay } from 'node:perf_hooks';
import { addDays, addMonths, todayIn } from '../../src/common/dates.js';
import { FactsRetention } from '../../src/insights/facts/retention.js';
import type { StepTx } from '../../src/jobs/tenant-steps.job.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const PEOPLE = Number(process.env.PERF_RETENTION_PEOPLE ?? 1000);
/** whole months of location figures that are due in the first night (a period made shorter; the seeded one has about one) */
const MONTHS = Number(process.env.PERF_RETENTION_MONTHS ?? 2);
/** teams under ten areas */
const TEAMS = Number(process.env.PERF_RETENTION_TEAMS ?? 100);
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
/** a transaction that locks facts (emptying a day, deleting a chunk) */
const LOCK_CEILING_MS = ceiling('RETENTION_LOCKING_TX', 2_000);
/** the process answers nobody while the sums of a month are added up */
const BLOCK_CEILING_MS = ceiling('RETENTION_BLOCKED', 1_000);

/**
 * The first night of the retention that deletes (PHASE11_CONTRACT §2.6, P11-C62): the sums of whole months, emptying
 * them day by day, deleting old facts. How long a transaction holds rows, and how long the process stands still.
 * The size of a large customer: PERF_RETENTION_PEOPLE=5000.
 */
describeDb(`Phase 11 stress — first night of the retention, ${PEOPLE} people × ${MONTHS} months`, () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('works in short transactions, goes on after its budget, and the second night has nothing to do', async () => {
    const X = await seedTestTenant(h, 'P11RN');
    const T = X.tenantId;
    const today = todayIn('Asia/Kolkata');
    const first = addMonths(`${today.slice(0, 7)}-01`, -(MONTHS + 1));
    const gone = addMonths(today, -14);
    await h.owner.tenant.update({
      where: { id: T },
      data: { policyDefaults: { gps: { summaryRetentionMonths: 1 }, insights: { factsRetentionMonths: 13 } } },
    });
    const root = X.nodeIds.ORG_REPORTING!.root!;
    await h.owner.$executeRaw`
      WITH lv AS (SELECT level_id FROM hierarchy_nodes WHERE id = ${root}::uuid),
      n AS (INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, code, name)
            SELECT gen_random_uuid(), ${T}::uuid, 'ORG_REPORTING', lv.level_id, 'RN' || g, 'RN' || g
              FROM lv, generate_series(1, ${TEAMS + 10}::int) g RETURNING id, substr(code, 3)::int AS g)
      INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
      SELECT ${T}::uuid, 'ORG_REPORTING', a.id, d.id, CASE WHEN a.id = d.id THEN 0 ELSE 1 END, DATE '2020-01-01'
        FROM n a JOIN n d ON a.id = d.id OR (a.g <= 10 AND d.g > 10 AND d.g % 10 = a.g % 10)
      ON CONFLICT DO NOTHING`;
    await h.owner.$executeRaw`
      UPDATE hierarchy_closure_history SET valid_from = '2020-01-01' WHERE tenant_id = ${T}::uuid`;
    await h.owner.$executeRaw`
      INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, created_at, updated_at)
      SELECT gen_random_uuid(), ${T}::uuid, 'RN-' || g, 'Night ' || g, '7' || lpad(g::text, 9, '0'), now(), now()
        FROM generate_series(1, ${PEOPLE}::int) g`;
    for (const m of [first, `${gone.slice(0, 7)}-01`])
      await h.owner.$executeRaw`SELECT ensure_kpi_fact_partitions(${m}::date, ${MONTHS + 2}::int)`;
    const fill = (from: string, to: string) => h.owner.$executeRaw`
      INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, distance_km, expected_minutes,
                                   tracked_minutes, tracking_rule, tracking_gaps, completed_visits)
      SELECT ${T}::uuid, u.id, d::date, 'LIVE', n.id, 12.5, 480, 400, '{"rule":"x"}'::jsonb, '[[1, 2]]'::jsonb, 5
        FROM (SELECT id, substr(employee_code, 4)::int AS k FROM users
               WHERE tenant_id = ${T}::uuid AND employee_code LIKE 'RN-%') u
        JOIN hierarchy_nodes n ON n.tenant_id = ${T}::uuid AND n.code = 'RN' || (11 + u.k % ${TEAMS}::int)
       CROSS JOIN generate_series(${from}::date, ${to}::date, INTERVAL '1 day') d`;
    await fill(first, addDays(today, -1));
    await fill(addDays(gone, -9), gone);
    await h.owner.$executeRaw`
      INSERT INTO kpi_fact_state (tenant_id, backfill_from, backfill_until, backfill_done_at, productive_done_at, retention_day)
      VALUES (${T}::uuid, ${first}::date, ${first}::date, now(), now(), ${addDays(today, -1)}::date)
      ON CONFLICT (tenant_id) DO UPDATE
         SET backfill_done_at = now(), productive_done_at = now(), retention_day = EXCLUDED.retention_day`;
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });

    const ret = h.app.get(FactsRetention);
    const db = h.app.get(PrismaService);
    // the transaction of a month's sums only reads facts; all others lock some
    const months: number[] = [];
    const locks: number[] = [];
    let reads = false;
    const inTx: StepTx = async (fn) => {
      const t0 = performance.now();
      try {
        return await db.withTenant(T, fn, { timeoutMs: 600_000 });
      } finally {
        (reads ? months : locks).push(performance.now() - t0);
        reads = false;
      }
    };
    const write = ret.writeNodeMonths.bind(ret);
    ret.writeNodeMonths = (...a) => {
      reads = true;
      return write(...a);
    };
    const was = { ...ret.limits };
    const loop = monitorEventLoopDelay({ resolution: 10 });
    const total: Record<string, number> = {};
    let runs = 0;
    let quiet = 0;
    let t0 = performance.now();
    let ms = 0;
    try {
      Object.assign(ret.limits, { deletes: true, budgetMs: Number(process.env.PERF_RETENTION_BUDGET_MS ?? 5_000) });
      loop.enable();
      for (let r: Record<string, number> = { go: 1 }; Object.keys(r).length && runs < 500; runs++) {
        r = await ret.run(inTx, T, today, '03:00');
        for (const [k, v] of Object.entries(r)) total[k] = (total[k] ?? 0) + v;
      }
      ms = Math.round(performance.now() - t0);
      // a later night with nothing due still looks for it
      await h.owner.kpiFactState.update({
        where: { tenantId: T },
        data: { retentionDay: new Date(addDays(today, -1)), nodeMonthsDay: null },
      });
      t0 = performance.now();
      expect(await ret.run(inTx, T, today, '03:00')).toEqual({});
      quiet = Math.round(performance.now() - t0);
    } finally {
      loop.disable();
      Object.assign(ret.limits, was);
      ret.writeNodeMonths = write;
    }
    const longestMonth = Math.round(Math.max(...months));
    const locking = Math.round(Math.max(...locks));
    const blocked = Math.round(loop.max / 1e6);
    process.stdout.write(
      `[perf] retention ${PEOPLE} × ${MONTHS}: ${JSON.stringify({ ms, quiet, runs, longestMonth, locking, blocked, ...total })}\n`,
    );
    const [left] = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM kpi_daily_facts
       WHERE tenant_id = ${T}::uuid AND date < ${addMonths(today, -1)}::date AND distance_km IS NOT NULL`;
    expect(left!.n).toBe(0);
    expect(total.nodeMonths).toBe((TEAMS + 10) * (MONTHS + (today.endsWith('-01') ? 0 : 1)));
    expect(locks.length).toBeGreaterThan(MONTHS * 28);
    expect(locking).toBeLessThan(LOCK_CEILING_MS);
    expect(blocked).toBeLessThan(BLOCK_CEILING_MS);
  }, 1_800_000);
});
