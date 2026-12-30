import { addDays } from '../../src/common/dates.js';
import { FactsBackfill } from '../../src/insights/facts/backfill.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import type { StepTx } from '../../src/jobs/tenant-steps.job.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

/** people per organization, measured one after the other (the growth check needs two) */
const SIZES = (process.env.PERF_BACKFILL_SIZES ?? '500,1000').split(',').map(Number);
/** days of the backfill window (the job's own window is BACKFILL.days = 400) */
const DAYS = Number(process.env.PERF_BACKFILL_DAYS ?? 60);
/** one completed visit every this many person-days */
const VISIT_EVERY = Number(process.env.PERF_BACKFILL_VISIT_EVERY ?? 2);
/** one run of the step stops after this (the job: 60 s); short, so the measurement sees many runs and a restart */
const RUN_BUDGET_MS = Number(process.env.PERF_BACKFILL_RUN_MS ?? 3_000);
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
/** §2.6: no transaction of the backfill longer than about a second (2 s allowed for a busy laptop) */
const TX_CEILING_MS = ceiling('BACKFILL_LONGEST_TX', 2_000);
/** a request for today's figures while the backfill works: answered (fresh or asOf) without waiting for the backfill */
const REQUEST_CEILING_MS = ceiling('BACKFILL_REQUEST', 2_000);
/** the time per person-day of the larger size may be at most this many times that of the smaller one */
const GROWTH = Number(process.env.PERF_BACKFILL_GROWTH ?? 1.5);

const pct = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;

/**
 * PHASE11_CONTRACT §2.6 (B3d): the backfill of the facts. The cost per person-day at two sizes (does it grow in
 * proportion?), its longest transaction, requests for today's figures of single people while it works (nobody waits
 * for it), and a restart in the middle: the in-memory chunk size is gone, it goes on where the stored progress says and
 * never writes a finished day again. Quick (about a minute): 500 and 1 000 people × 60 days. The long run of the
 * phase: PERF_BACKFILL_SIZES=5000 PERF_BACKFILL_DAYS=400 (with PERF_BACKFILL_RUN_MS=60000, the job's own budget).
 */
describeDb(`Phase 11 stress — KPI backfill, ${SIZES.join(' / ')} people × ${DAYS} days`, () => {
  let h: Harness;
  const results: Record<string, Record<string, number>> = {};

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    process.stdout.write(`[perf] Phase 11 backfill (days=${DAYS}): ${JSON.stringify(results)}\n`);
    await h?.close();
  });

  for (const N of SIZES)
    it(`${N} people × ${DAYS} days: in proportion, short transactions, requests not held up, goes on after a restart`, async () => {
      const r: Record<string, number> = {};
      results[N] = r;
      const A = await seedTestTenant(h, `P11BF${N}`);
      const T = A.tenantId;
      const today = A.today;
      const first = addDays(today, -(DAYS + 5));
      const db = h.app.get(PrismaService);
      const b = h.app.get(FactsBackfill);
      const f = h.app.get(FactsService);
      let t0 = performance.now();
      await h.owner.tenant.update({ where: { id: T }, data: { createdAt: new Date(`${first}T06:00:00Z`) } });
      await h.owner.user.updateMany({ where: { tenantId: T }, data: { createdAt: new Date(`${first}T07:00:00Z`) } });
      await h.owner.$executeRaw`
        INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, reports_to_user_id, created_at, updated_at)
        SELECT gen_random_uuid(), ${T}::uuid, 'BF-' || g, 'Backfill ' || g, '7' || lpad(g::text, 9, '0'),
               ${A.managerId}::uuid, ${new Date(`${first}T07:00:00Z`)}, now()
          FROM generate_series(1, ${N}) g`;
      await h.owner.$executeRaw`
        INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
        SELECT gen_random_uuid(), ${T}::uuid, 'ORG_REPORTING', ${A.nodeIds.ORG_REPORTING!.team}::uuid, id, true,
               ${first}::date
          FROM users WHERE tenant_id = ${T}::uuid AND employee_code LIKE 'BF-%'`;
      const w = await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId: T, key: 'visit', isPublished: true },
      });
      const done = (w.definition as { states: { code: string; category: string }[] }).states.find(
        (x) => x.category === 'DONE',
      )!.code;
      await h.owner.$executeRaw`
        INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, status, workflow_version, outcome,
                            completed_at, productive, updated_at)
        SELECT gen_random_uuid(), ${T}::uuid, ${A.customerIds[0]!}::uuid, u.id, d::date, ${done}, ${w.version},
               'ORDER', d + INTERVAL '11 hours', false, now()
          FROM (SELECT id, row_number() OVER (ORDER BY id) AS k FROM users
                 WHERE tenant_id = ${T}::uuid AND employee_code LIKE 'BF-%') u
         CROSS JOIN generate_series(${addDays(today, -(DAYS + 1))}::date, ${addDays(today, -2)}::date,
                                    INTERVAL '1 day') d
         WHERE (u.k + EXTRACT(DOY FROM d)::int) % ${VISIT_EVERY} = 0`;
      // the window of the measurement: DAYS days before yesterday
      await h.owner.$executeRaw`
        INSERT INTO kpi_fact_state (tenant_id, backfill_from, backfill_until)
        VALUES (${T}::uuid, ${addDays(today, -1)}::date, ${addDays(today, -(DAYS + 1))}::date)
        ON CONFLICT (tenant_id) DO UPDATE SET backfill_from = EXCLUDED.backfill_from,
                                              backfill_until = EXCLUDED.backfill_until`;
      await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
      await h.owner.$executeRawUnsafe('ANALYZE users, visits, node_user_assignments');
      r.seedMs = Math.round(performance.now() - t0);
      const people = (
        await h.owner.user.findMany({ where: { tenantId: T }, select: { id: true }, orderBy: { id: 'asc' } })
      ).map((u) => u.id);
      const personDays = people.length * DAYS;

      let longest = 0;
      const inTx: StepTx = async (fn) => {
        const s = performance.now();
        try {
          return await db.withTenant(T, fn, { timeoutMs: 600_000 });
        } finally {
          longest = Math.max(longest, performance.now() - s);
        }
      };
      const state = async () =>
        (
          await h.owner.$queryRaw<{ from: string | null; done: boolean; pdone: boolean }[]>`
            SELECT backfill_from::text AS "from", backfill_done_at IS NOT NULL AS done,
                   productive_done_at IS NOT NULL AS pdone FROM kpi_fact_state WHERE tenant_id = ${T}::uuid`
        )[0]!;
      const live = async () =>
        Number(
          (
            await h.owner.$queryRaw<{ n: bigint }[]>`
              SELECT count(*) AS n FROM kpi_daily_facts
               WHERE tenant_id = ${T}::uuid AND edition = 'LIVE' AND date < ${addDays(today, -1)}::date`
          )[0]!.n,
        );

      // requests for today's figures of one person at a time, all along the backfill
      const latencies: number[] = [];
      let fresh = 0;
      let stop = false;
      const requests = (async () => {
        let i = 0;
        while (!stop) {
          const u = people[(i++ * 7919) % people.length]!;
          await h.owner.$executeRaw`
            INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
            VALUES (${T}::uuid, ${u}::uuid, ${today}::date, 'perf')`;
          const s = performance.now();
          const out = await f.refresh(T, [u], today);
          latencies.push(performance.now() - s);
          if (out.fresh) fresh++;
          await new Promise((res) => setTimeout(res, 50));
        }
      })();

      const budget = b.limits.budgetMs;
      b.limits.budgetMs = RUN_BUDGET_MS;
      let runs = 0;
      let restart: { at: Date; from: string } | null = null;
      try {
        t0 = performance.now();
        for (; runs < 100_000; runs++) {
          await b.run(inTx, T, today, new Date());
          const s = await state();
          if (s.pdone && r.productiveMs === undefined) r.productiveMs = Math.round(performance.now() - t0);
          if (s.done) break;
          // a restart once about half is written: the in-memory chunk size is gone, the stored progress stays
          if (!restart && s.from && (await live()) >= personDays / 2) {
            restart = { at: new Date(), from: s.from };
            (Reflect.get(b, 'chunk') as Map<string, number>).clear();
          }
        }
        r.backfillMs = Math.round(performance.now() - t0);
      } finally {
        b.limits.budgetMs = budget;
        stop = true;
        await requests;
      }
      r.runs = runs + 1;
      r.personDays = personDays;
      r.msPerThousandPersonDays = Math.round((r.backfillMs / personDays) * 1000);
      r.longestTxMs = Math.round(longest);
      r.requests = latencies.length;
      r.requestP50Ms = Math.round(pct(latencies, 0.5));
      r.requestP95Ms = Math.round(pct(latencies, 0.95));
      r.requestMaxMs = Math.round(pct(latencies, 1));
      r.requestsFresh = fresh;
      process.stdout.write(`[perf] backfill N=${N} days=${DAYS}: ${JSON.stringify(r)}\n`);

      // every person-day of the window once, nothing else
      expect((await state()).done).toBe(true);
      expect(await live()).toBe(personDays);
      // after the restart it went on: the days finished before it were not written again
      expect(restart, 'never reached half: raise PERF_BACKFILL_DAYS or lower PERF_BACKFILL_RUN_MS').not.toBeNull();
      const again = Number(
        (
          await h.owner.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM kpi_daily_facts
             WHERE tenant_id = ${T}::uuid AND edition = 'LIVE' AND date >= ${restart!.from}::date
               AND date < ${addDays(today, -1)}::date AND computed_at > ${restart!.at}`
        )[0]!.n,
      );
      expect(again, 'finished days written again after the restart').toBe(0);
      expect(longest, 'longest transaction of the backfill').toBeLessThan(TX_CEILING_MS);
      expect(latencies.length).toBeGreaterThan(0);
      expect(r.requestMaxMs, 'a request for today waited for the backfill').toBeLessThan(REQUEST_CEILING_MS);
    });

  it('the cost per person-day grows in proportion with the number of people', () => {
    if (SIZES.length < 2) return;
    const a = results[SIZES[0]!];
    const z = results[SIZES[SIZES.length - 1]!];
    expect(a?.msPerThousandPersonDays && z?.msPerThousandPersonDays).toBeTruthy();
    expect(z!.msPerThousandPersonDays! / a!.msPerThousandPersonDays!).toBeLessThan(GROWTH);
  });
});
