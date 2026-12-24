import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { addDays } from '../../src/common/dates.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { createHarness, describeDb, type Harness, login, seedTestTenant } from '../support/harness.js';

const N = Number(process.env.PERF_N ?? 2_000);
const DAYS = Number(process.env.PERF_DAYS ?? 30);
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
// ceilings ≈ 3× the times measured 2026-12-24 (embedded PostgreSQL, laptop; §13.B3b)
const TRIGGER_OVERHEAD = Number(process.env.PERF_TRIGGER_OVERHEAD ?? 3);
const MARKS_CEILING_MS = ceiling('KPI_MARKS', 180_000);
/** §2.6: no transaction of the facts job longer than about a second (2 s allowed for a busy laptop) */
const TX_CEILING_MS = ceiling('KPI_LONGEST_TX', 2_000);
/** a phone's pull sees a new visit while the job works: at most about one chunk later */
const PULL_CEILING_MS = ceiling('KPI_PULL', 5_000);

/**
 * PHASE11_CONTRACT §2.6, §11 (B3b): the speed of the mark triggers (bulk insert of visits with and without them), the
 * facts job over N people × DAYS days (marks chunks, rollover, period facts) with the longest transaction of each step
 * — measured in the job and, independently, in pg_stat_activity — and a phone that pulls while the job runs.
 */
describeDb(`Phase 11 stress — KPI facts at ${N} employees × ${DAYS} days`, () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let tid = '';
  const times: Record<string, number> = {};
  const time = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    process.stdout.write(`[perf] phase11 facts ${label} …\n`);
    const t0 = performance.now();
    const out = await fn();
    times[label] = Math.round(performance.now() - t0);
    return out;
  };
  const today = () => A.today;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P11KF');
    tid = A.tenantId;
    await time('seedPeople', async () => {
      await h.owner.$executeRaw`
        INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, reports_to_user_id, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, 'KF-' || g, 'Perf ' || g, '6' || lpad(g::text, 9, '0'),
               ${A.managerId}::uuid, now()
          FROM generate_series(1, ${N}) g`;
      await h.owner.$executeRaw`
        INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
        SELECT gen_random_uuid(), ${tid}::uuid, 'ORG_REPORTING', ${A.nodeIds.ORG_REPORTING!.team}::uuid, id, true,
               DATE '2026-01-01'
          FROM users WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'KF-%'`;
      await h.owner.$executeRaw`
        INSERT INTO customers (id, tenant_id, code, name, status, assigned_user_id, source, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, 'KFC-' || g, 'Perf customer ' || g, 'ACTIVE', NULL, 'SYSTEM', now()
          FROM generate_series(1, 2000) g`;
      await h.owner.planningPeriod.create({
        data: {
          tenantId: tid,
          kind: 'MONTH',
          startDate: new Date(`${today().slice(0, 8)}01T00:00:00Z`),
          endDate: new Date(`${addDays(`${addDays(`${today().slice(0, 8)}01`, 40).slice(0, 8)}01`, -1)}T00:00:00Z`),
        },
      });
    });
    await h.owner.$executeRawUnsafe('ANALYZE users, node_user_assignments, customers');
  });
  afterAll(async () => {
    process.stdout.write(`[perf] Phase 11 facts timings (ms, N=${N}, days=${DAYS}): ${JSON.stringify(times)}\n`);
    await h?.close();
  });

  /** N × DAYS visits (one a day each), as one statement; `on` = with the mark triggers */
  const insertVisits = async (tag: string, on: boolean) => {
    const sql = `
      INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, sequence, status, workflow_version, productive)
      SELECT gen_random_uuid(), u.tenant_id, c.id, u.id, $2::date - d, 1, 'COMPLETED', 1, (d % 3 = 0)
        FROM users u
        CROSS JOIN generate_series(0, ${DAYS - 1}) d
        JOIN LATERAL (SELECT id FROM customers WHERE tenant_id = u.tenant_id AND code = 'KFC-' || (1 + abs(hashtext(u.id::text || d)) % 2000)) c ON true
       WHERE u.tenant_id = $1::uuid AND u.employee_code LIKE 'KF-%'`;
    const c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    try {
      await c.query('BEGIN');
      if (!on) await c.query('ALTER TABLE visits DISABLE TRIGGER USER');
      const t0 = performance.now();
      await c.query(sql, [tid, today()]);
      times[tag] = Math.round(performance.now() - t0);
      if (on) await c.query('COMMIT');
      else await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  };

  it(`mark triggers: ${N * DAYS} visits in one statement, with and without them`, async () => {
    // the placements of the seed marked their days (from 2026-01-01): not part of this measurement
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: tid } });
    await insertVisits('visitsWithoutTriggers', false);
    await insertVisits('visitsWithTriggers', true);
    const marks = await h.owner.kpiDirtyMark.count({ where: { tenantId: tid } });
    times.marks = marks;
    // one mark per (person, day) — the statement trigger groups the rows of one statement
    expect(marks).toBe(N * DAYS);
    expect(times.visitsWithTriggers).toBeLessThan(Math.max(5_000, times.visitsWithoutTriggers! * TRIGGER_OVERHEAD));
    // a single-row write (the API's case)
    const one = await h.owner.visit.findFirstOrThrow({ where: { tenantId: tid } });
    const t0 = performance.now();
    for (let i = 0; i < 50; i++)
      await h.owner.visit.update({ where: { id: one.id }, data: { productive: i % 2 === 0 } });
    times.singleUpdateAvg = Math.round(((performance.now() - t0) / 50) * 100) / 100;
    expect(times.singleUpdateAvg).toBeLessThan(50);
    await h.owner.$executeRawUnsafe('ANALYZE visits, kpi_dirty_marks');
  });

  it(`facts job over ${N * DAYS} person-days: short transactions; a phone's pull sees a new visit while it works`, async () => {
    const svc = h.app.get(FactsService);
    svc.longestTxMs.clear();
    // independent check: the oldest open transaction of the database, every 50 ms
    const mon = new pg.Client({ connectionString: inject('ownerUrl') });
    await mon.connect();
    let longestSeen = 0;
    let stop = false;
    const watch = (async () => {
      while (!stop) {
        const r = await mon.query<{ ms: number | null }>(`
          SELECT (extract(epoch FROM max(clock_timestamp() - xact_start)) * 1000)::int AS ms FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL
             AND state <> 'idle' AND query NOT ILIKE '%pg_stat_activity%'`);
        longestSeen = Math.max(longestSeen, r.rows[0]?.ms ?? 0);
        await new Promise((res) => setTimeout(res, 50));
      }
    })();
    // the phone: everything pulled once, then it writes a visit while the job runs
    const field = await login(h, A.code);
    let cursor: string | undefined;
    const pull = async () => {
      const d = (
        await h
          .http()
          .get(`/api/v1/mobile/sync/pull?dataset=visits${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
          .set(field.headers)
          .expect(200)
      ).body.data as { changes: { id?: string; record?: { id?: string } }[]; nextCursor: string; hasMore: boolean };
      cursor = d.nextCursor;
      return d;
    };
    for (let i = 0; i < 100 && (await pull()).hasMore; i++);
    const job = h.app.get(InsightsFactsJob);
    let jobDone = false;
    const run = time('marksStep', () =>
      job.runTenant(tid, { day: today(), hhmm: '10:00', only: ['marks'] }).finally(() => (jobDone = true)),
    );
    await new Promise((res) => setTimeout(res, 3_000));
    expect(jobDone).toBe(false);
    const vid = randomUUID();
    await h.owner.visit.create({
      data: {
        id: vid,
        tenantId: tid,
        customerId: A.customerIds[0]!,
        userId: A.userId,
        plannedDate: new Date(`${today()}T00:00:00Z`),
        status: 'PLANNED',
        workflowVersion: 1,
      },
    });
    const t0 = performance.now();
    let seen = false;
    while (!seen && performance.now() - t0 < 60_000) {
      const d = await pull();
      seen = d.changes.some((c) => (c.record?.id ?? c.id) === vid);
      if (!seen) await new Promise((res) => setTimeout(res, 100));
    }
    times.pullSeesNewVisit = Math.round(performance.now() - t0);
    times.jobStillRunningWhenSeen = jobDone ? 0 : 1;
    const r = await run;
    times.factDays = r.factDays ?? 0;
    times.factChunks = r.factChunks ?? 0;
    // rollover (N × 2 marks) and the next marks run, then the period facts
    await time('rolloverAndMarks', () =>
      job.runTenant(tid, { day: today(), hhmm: '00:10', only: ['rollover', 'marks'] }),
    );
    await time('periodStep', () =>
      job.runTenant(tid, { day: today(), hhmm: '10:00', only: ['period'], scheduled: false }),
    );
    stop = true;
    await watch;
    await mon.end();
    for (const [k, v] of svc.longestTxMs) times[`longestTx.${k}`] = Math.round(v);
    times.longestTxSeen = longestSeen;
    expect(seen).toBe(true);
    expect(times.pullSeesNewVisit).toBeLessThan(PULL_CEILING_MS);
    expect(times.factDays).toBeGreaterThanOrEqual(N * DAYS);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: tid } })).toBe(0);
    expect(times.marksStep).toBeLessThan(MARKS_CEILING_MS);
    for (const [k, v] of svc.longestTxMs) expect(v, `longest transaction of ${k}`).toBeLessThan(TX_CEILING_MS);
    expect(longestSeen).toBeLessThan(TX_CEILING_MS * 2);
  });
});
