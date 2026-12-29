import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { addDays } from '../../src/common/dates.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { createHarness, describeDb, type Harness, login, seedTestTenant, syncOp } from '../support/harness.js';

const N = Number(process.env.PERF_N ?? 10_000);
const DAYS = Number(process.env.PERF_DAYS ?? 4);
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
/** §11.1: the mark triggers add at most 10 % to a sync push of 100 operations (+ 30 ms for scheduler jitter) */
const PUSH_OVERHEAD = Number(process.env.PERF_KPI_PUSH_OVERHEAD ?? 1.1);
/** bulk statements (imports, jobs): the statement trigger may at most double the time */
const BULK_OVERHEAD = Number(process.env.PERF_KPI_BULK_OVERHEAD ?? 2);
/** rounds of the bulk statement with and without the triggers, alternating which goes first */
const BULK_ROUNDS = Number(process.env.PERF_KPI_BULK_ROUNDS ?? 5);
/** §11.1: marks of 5 000 people × 2 days ≤ 60 s — measured here with N people × 2 days (the rollover) */
const ROLLOVER_CEILING_MS = ceiling('KPI_ROLLOVER', 60_000);
/** §2.6: no transaction of the facts job longer than about a second (2 s allowed for a busy laptop) */
const TX_CEILING_MS = ceiling('KPI_LONGEST_TX', 2_000);
/** a phone's pull sees a new visit while the job works: at most about one chunk later */
const PULL_CEILING_MS = ceiling('KPI_PULL', 5_000);
const TABLES = [
  'visits',
  'plan_items',
  'plans',
  'form_submissions',
  'customers',
  'customer_history',
  'node_user_assignments',
  'users',
  'employee_profiles',
  'employee_status_history',
  'exception_events',
  'carry_forward_records',
];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/**
 * PHASE11_CONTRACT §2.6, §11.1 (B3b): the cost of the mark triggers (a sync push of 100 operations and a bulk insert,
 * each with and without the triggers), the facts job over N people × DAYS days and the rollover of N people × 2 days,
 * the longest transaction of each step — measured in the job and, independently, in pg_stat_activity — and a phone
 * that pulls while the job runs.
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
  /** switches the KPI mark triggers (only those) off or on again */
  const markTriggers = async (c: pg.Client, on: boolean) => {
    for (const t of TABLES)
      for (const s of ['ins', 'upd', 'del'])
        await c.query(`ALTER TABLE ${t} ${on ? 'ENABLE' : 'DISABLE'} TRIGGER kpi_mark_${t}_${s}`);
  };
  const owner = async () => {
    const c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    return c;
  };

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
      const first = `${today().slice(0, 8)}01`;
      await h.owner.planningPeriod.create({
        data: {
          tenantId: tid,
          kind: 'MONTH',
          startDate: new Date(`${first}T00:00:00Z`),
          endDate: new Date(`${addDays(`${addDays(first, 40).slice(0, 8)}01`, -1)}T00:00:00Z`),
        },
      });
    });
    // the placements of the seed marked their days (from 2026-01-01): not part of these measurements
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: tid } });
    await h.owner.$executeRawUnsafe('ANALYZE users, node_user_assignments, customers');
  });
  afterAll(async () => {
    process.stdout.write(`[perf] Phase 11 facts timings (ms, N=${N}, days=${DAYS}): ${JSON.stringify(times)}\n`);
    await h?.close();
  });

  it('mark triggers on a sync push of 100 operations: at most 10 % more time', async () => {
    const field = await login(h, A.code);
    const push = async () => {
      const ops = Array.from({ length: 100 }, (_, i) =>
        syncOp({
          entity: 'customer',
          op: 'CREATE',
          payload: { name: `Push ${randomUUID().slice(0, 8)} ${i}`, category: 'A' },
        }),
      );
      const t0 = performance.now();
      const r = await h
        .http()
        .post('/api/v1/mobile/sync/push')
        .set(field.headers)
        .send({ operations: ops })
        .expect(200);
      const ms = performance.now() - t0;
      const results = (r.body.data as { results: { status: string }[] }).results;
      expect(results.filter((x) => x.status === 'ACCEPTED').length).toBe(100);
      return ms;
    };
    await push(); // warm-up
    const on: number[] = [];
    const off: number[] = [];
    const c = await owner();
    try {
      for (let i = 0; i < 7; i++) {
        on.push(await push());
        await markTriggers(c, false);
        try {
          off.push(await push());
        } finally {
          await markTriggers(c, true);
        }
      }
    } finally {
      await markTriggers(c, true);
      await c.end();
    }
    times.push100WithTriggers = Math.round(median(on));
    times.push100WithoutTriggers = Math.round(median(off));
    expect(times.push100WithTriggers).toBeLessThanOrEqual(times.push100WithoutTriggers * PUSH_OVERHEAD + 30);
  });

  it(`mark triggers on a bulk statement: ${N * DAYS} visits, with and without them`, async () => {
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: tid } });
    const sql = `
      INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, sequence, status, workflow_version, productive)
      SELECT gen_random_uuid(), u.tenant_id, c.id, u.id, $2::date - d, 1, 'COMPLETED', 1, (d % 3 = 0)
        FROM users u
        CROSS JOIN generate_series(0, ${DAYS - 1}) d
        JOIN LATERAL (SELECT id FROM customers WHERE tenant_id = u.tenant_id
                        AND code = 'KFC-' || (1 + abs(hashtext(u.id::text || d)) % 2000)) c ON true
       WHERE u.tenant_id = $1::uuid AND u.employee_code LIKE 'KF-%'`;
    const c = await owner();
    try {
      // with and without, alternately (the order of the runs changed the result: review), each in a transaction that
      // is rolled back; the median of each — then once for real, with the triggers
      const once = async (on: boolean) => {
        await c.query('BEGIN');
        if (!on) await markTriggers(c, false);
        const t0 = performance.now();
        await c.query(sql, [tid, today()]);
        const ms = performance.now() - t0;
        await c.query('ROLLBACK');
        return ms;
      };
      const withT: number[] = [];
      const withoutT: number[] = [];
      for (let k = 0; k < BULK_ROUNDS; k++)
        for (const on of k % 2 ? [true, false] : [false, true]) (on ? withT : withoutT).push(await once(on));
      times.bulkVisitsWithTriggers = Math.round(median(withT));
      times.bulkVisitsWithoutTriggers = Math.round(median(withoutT));
      process.stdout.write(
        `[perf] phase11 facts bulk visits (ms, alternating): with ${JSON.stringify(withT.map(Math.round))} without ${JSON.stringify(withoutT.map(Math.round))}\n`,
      );
      await c.query(sql, [tid, today()]);
    } finally {
      await c.end();
    }
    times.marks = await h.owner.kpiDirtyMark.count({ where: { tenantId: tid } });
    // one mark per (person, day) — the statement trigger groups the rows of one statement
    expect(times.marks).toBe(N * DAYS);
    expect(times.bulkVisitsWithTriggers).toBeLessThan(Math.max(5_000, times.bulkVisitsWithoutTriggers * BULK_OVERHEAD));
    await h.owner.$executeRawUnsafe('ANALYZE visits, kpi_dirty_marks');
  });

  it(`facts job over ${N * DAYS} person-days: short transactions; a phone's pull sees a new visit while it works`, async () => {
    const svc = h.app.get(FactsService);
    svc.longestTxMs.clear();
    svc.longestTxSize.clear();
    // independent check: the oldest open transaction of the database, every 50 ms
    const mon = await owner();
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
    // the phone: everything pulled once, then a visit is written while the job runs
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
    const before = await h.owner.kpiDirtyMark.count({ where: { tenantId: tid } });
    let jobDone = false;
    const run = time('marksStep', () =>
      job.runTenant(tid, { day: today(), hhmm: '10:00', only: ['marks'] }).finally(() => (jobDone = true)),
    );
    // wait until the job has committed a few chunks (it is working), then write
    for (let i = 0; i < 600; i++) {
      const left = await h.owner.kpiDirtyMark.count({ where: { tenantId: tid } });
      if (left <= before - 2 * 500 || jobDone) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(jobDone, 'the job ended before the phone wrote: use more people or days').toBe(false);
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
    // the rollover: N people × 2 days marked and computed
    await time('rolloverMarks', () =>
      job.runTenant(tid, { day: addDays(today(), 1), hhmm: '00:10', only: ['rollover'] }),
    );
    times.rolloverMarkCount = await h.owner.kpiDirtyMark.count({ where: { tenantId: tid } });
    await time('rolloverFacts', () => job.runTenant(tid, { day: addDays(today(), 1), hhmm: '00:15', only: ['marks'] }));
    await time('periodStep', () =>
      job.runTenant(tid, { day: today(), hhmm: '10:00', only: ['period'], scheduled: false }),
    );
    stop = true;
    await watch;
    await mon.end();
    for (const [k, v] of svc.longestTxMs) times[`longestTx.${k}`] = Math.round(v);
    for (const [k, v] of svc.longestTxSize) times[`longestTxSize.${k}`] = v;
    times.longestTxSeen = longestSeen;
    expect(seen).toBe(true);
    expect(times.pullSeesNewVisit).toBeLessThan(PULL_CEILING_MS);
    expect(times.factDays).toBeGreaterThanOrEqual(N * DAYS);
    expect(times.rolloverMarkCount).toBeGreaterThanOrEqual(N * 2);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: tid } })).toBe(0);
    expect((times.rolloverMarks ?? 0) + (times.rolloverFacts ?? 0)).toBeLessThan(ROLLOVER_CEILING_MS);
    for (const [k, v] of svc.longestTxMs) expect(v, `longest transaction of ${k}`).toBeLessThan(TX_CEILING_MS);
    expect(longestSeen).toBeLessThan(TX_CEILING_MS * 2);
  });
});
