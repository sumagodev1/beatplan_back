import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject, vi } from 'vitest';
import { addDays, type IsoDay, todayIn } from '../../src/common/dates.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import { FactsBackfill } from '../../src/insights/facts/backfill.js';
import { FactsService, setAsideSql } from '../../src/insights/facts/facts.service.js';
import { FactsRetention, monthsBefore, RETENTION } from '../../src/insights/facts/retention.js';
import { InProcessJobScheduler } from '../../src/jobs/in-process-scheduler.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import type { StepTx } from '../../src/jobs/tenant-steps.job.js';
import { PlatformAuditService } from '../../src/platform/platform-audit.service.js';
import { PolicyService } from '../../src/policy/policy.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { recheckProductive } from '../../src/visits/visit-productive.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const monthOf = (d: IsoDay): IsoDay => `${d.slice(0, 7)}-01`;
const n0 = (r: pg.QueryResult): unknown => (r.rows[0] as { n: unknown }).n;

/**
 * B3d security review (a27d68e) and code review (a24b0e4), second round: fixed search_path on every function, the
 * backfill and the deletion period of organizations that do not operate, dropping partitions without stopping readers,
 * the organization's own day and period in the purge functions, person-days set aside, the productive race.
 */
describeDb('Phase 11 B3d — security and code review, second round', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: typeof A;
  let c: pg.Client;
  const today = todayIn('Asia/Kolkata');

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'B3SA');
    B = await seedTestTenant(h, 'B3SB');
    c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    await c.query(`SET statement_timeout = '60s'`);
  }, 300_000);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await c?.end();
    await h?.close();
  });

  /** a transaction of the API role in one organization */
  const app = async <X>(tenant: string | null, fn: (a: pg.Client) => Promise<X>): Promise<X> => {
    const a = new pg.Client({ connectionString: inject('appUrl') });
    await a.connect();
    try {
      await a.query(`SET statement_timeout = '30s'`);
      await a.query('BEGIN');
      if (tenant) await a.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenant]);
      const r = await fn(a);
      await a.query('COMMIT');
      return r;
    } finally {
      await a.end();
    }
  };
  const refused = (p: Promise<unknown>) =>
    p.then(
      (x) => `passed: ${JSON.stringify(x)}`,
      (e: unknown) => String(e),
    );
  /** the API role makes a temporary table named pg_class that says it owns `table` */
  const shadow = (table: string) => [
    `CREATE TEMP TABLE pg_class (oid oid, relowner oid)`,
    `INSERT INTO pg_temp.pg_class SELECT 'public.${table}'::regclass::oid,
       (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)`,
  ];

  it('S1 catalogue: every function of the schema has a fixed search_path; definer functions on guarded tables are known', async () => {
    const loose = await c.query<{ f: string }>(`
      SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
       WHERE n.nspname = 'public' AND d.objid IS NULL AND p.prokind = 'f'
         AND (p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) x WHERE x LIKE 'search_path=%'))
       ORDER BY 1`);
    expect(loose.rows.map((r) => r.f)).toEqual([]);
    // a definer function runs as the owner of the tables and so passes the owner checks of the two guards
    const definers = await c.query<{ n: string }>(`
      SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE s.nspname = 'public' AND p.prosecdef
         AND p.prosrc ~* '(kpi_daily_facts|kpi_period_facts|location_daily_summaries)' ORDER BY 1`);
    expect(definers.rows.map((r) => r.n)).toEqual([
      'drop_kpi_fact_partitions_before',
      'ensure_kpi_fact_partitions',
      'kpi_mark_all_stored',
      'kpi_purge_daily_facts',
      'kpi_purge_period_facts',
    ]);
    // of them only the purge functions change rows (the others create or drop whole partitions)
    const writers = await c.query<{ n: string }>(`
      SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE s.nspname = 'public' AND p.prosecdef
         AND p.prosrc ~* '(delete from|update|insert into)\\s+(public\\.)?(kpi_daily_facts|kpi_period_facts|location_daily_summaries)\\M'
       ORDER BY 1`);
    expect(writers.rows.map((r) => r.n)).toEqual(['kpi_purge_daily_facts', 'kpi_purge_period_facts']);
  });

  it('S1 the owner checks cannot be passed with a temporary pg_class: CLOSED facts and a final summary', async () => {
    const pid = randomUUID();
    const old = monthsBefore(today, 30);
    await c.query(
      `INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date, status)
       VALUES ($1, $2, 'WEEK', $3::date, $3::date + 6, 'CLOSED')`,
      [pid, A.tenantId, old],
    );
    await c.query(
      `INSERT INTO kpi_period_facts (tenant_id, period_id, user_id, edition, coverage_due) VALUES ($1, $2, $3, 'CLOSED', 1)`,
      [A.tenantId, pid, A.userId],
    );
    const closed = await refused(
      app(A.tenantId, async (a) => {
        await a.query(`SELECT set_config('app.kpi_retention', 'on', true)`);
        for (const q of shadow('kpi_period_facts')) await a.query(q);
        return (await a.query(`DELETE FROM kpi_period_facts WHERE period_id = $1 AND edition = 'CLOSED'`, [pid]))
          .rowCount;
      }),
    );
    expect(closed).toMatch(/closed facts are never changed/);

    const day = addDays(today, -201);
    await c.query(
      `INSERT INTO location_daily_summaries (id, tenant_id, user_id, date, distance_km, samples, computed_at, raw_deleted_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 5, 9, now(), now())`,
      [A.tenantId, A.userId, day],
    );
    const final = await refused(
      app(A.tenantId, async (a) => {
        await a.query(`SELECT set_config('app.summary_correction', 'on', true)`);
        for (const q of shadow('location_daily_summaries')) await a.query(q);
        return (
          await a.query(`UPDATE location_daily_summaries SET distance_km = 99, raw_deleted_at = NULL WHERE date = $1`, [
            day,
          ])
        ).rowCount;
      }),
    );
    expect(final).toMatch(/summary is final/);
    const [s] = (
      await c.query(
        `SELECT distance_km::text km, raw_deleted_at IS NOT NULL AS final FROM location_daily_summaries
          WHERE tenant_id = $1 AND date = $2`,
        [A.tenantId, day],
      )
    ).rows;
    expect(s).toEqual({ km: '5.000', final: true });
    // the purge function still deletes the closed period of the organization, as the owner
    expect(await app(A.tenantId, async (a) => n0(await a.query('SELECT kpi_purge_period_facts($1) n', [pid])))).toBe(1);
  });

  it("L3 the purge functions keep the organization's own longer period", async () => {
    const T = B.tenantId;
    const keep = async (months: unknown) =>
      c.query(
        `UPDATE tenants SET policy_settings = jsonb_set(COALESCE(policy_settings, '{}'::jsonb), '{insights}',
           COALESCE(policy_settings -> 'insights', '{}'::jsonb) || jsonb_build_object('factsRetentionMonths', $2::jsonb))
          WHERE id = $1`,
        [T, JSON.stringify(months)],
      );
    const purge = (n: number) =>
      refused(
        app(T, async (a) =>
          n0(await a.query('SELECT kpi_purge_daily_facts($1::date, 10) n', [monthsBefore(today, n)])),
        ),
      );
    const [{ dflt }] = (
      await c.query(
        `SELECT (default_value)::int AS dflt FROM policy_fields WHERE path = 'insights.factsRetentionMonths'`,
      )
    ).rows;
    // without an own value: the field's default
    expect(await purge(dflt - 1)).toMatch(/kept at least/);
    expect(await purge(dflt + 1)).toMatch(/^passed/);
    try {
      await keep(40);
      expect(await purge(39)).toMatch(/kept at least 40 months/);
      expect(await purge(41)).toMatch(/^passed/);
      // a value outside the field's range is not the organization's value: the default applies
      await keep(500);
      expect(await purge(dflt - 1)).toMatch(/kept at least/);
      await keep('x');
      expect(await purge(dflt + 1)).toMatch(/^passed/);
    } finally {
      await c.query(
        `UPDATE tenants SET policy_settings = policy_settings #- '{insights,factsRetentionMonths}' WHERE id = $1`,
        [T],
      );
    }
  });

  it('L1 dropping partitions accepts the organization day one ahead of the database day', async () => {
    const [{ d }] = (await c.query(`SELECT CURRENT_DATE::text AS d`)).rows;
    const ahead = addDays(d, 1);
    const [{ hi }] = (
      await c.query(`SELECT max_value::int AS hi FROM policy_fields WHERE path = 'insights.factsRetentionMonths'`)
    ).rows;
    const drop = (day: IsoDay) =>
      refused(
        app(A.tenantId, async (a) =>
          n0(await a.query('SELECT dropped n FROM drop_kpi_fact_partitions_before($1::date)', [day])),
        ),
      );
    expect(await drop(monthsBefore(ahead, hi))).toMatch(/^passed/);
    expect(await drop(monthsBefore(addDays(ahead, 1), hi))).toMatch(/may be kept/);
    expect(
      await refused(
        app(null, async (a) =>
          n0(await a.query('SELECT dropped n FROM drop_location_partitions_before($1::date)', [addDays(d, -394)])),
        ),
      ),
    ).toMatch(/^passed/);
  });

  it('S3 a partition in use is left for the next night; readers of other organizations do not wait behind the drop', async () => {
    const old = monthOf(monthsBefore(today, 63));
    const name = `kpi_daily_facts_p${old.slice(0, 7).replace('-', '')}`;
    await c.query(
      `CREATE TABLE IF NOT EXISTS ${name} PARTITION OF kpi_daily_facts FOR VALUES FROM ('${old}') TO ('${monthsBefore(old, -1)}')`,
    );
    const long = new pg.Client({ connectionString: inject('appUrl') });
    const reader = new pg.Client({ connectionString: inject('appUrl') });
    await long.connect();
    await reader.connect();
    try {
      await long.query('BEGIN');
      await long.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [B.tenantId]);
      await long.query(`SELECT count(*) FROM kpi_daily_facts WHERE date = $1`, [today]);
      const t0 = performance.now();
      // second look: the partition left is counted (the job's summary shows it as factPartitionsBusy)
      const drop = app(
        A.tenantId,
        async (a) =>
          (await a.query('SELECT * FROM drop_kpi_fact_partitions_before($1::date)', [monthsBefore(today, 61)]))
            .rows[0] as unknown,
      );
      await new Promise((r) => setTimeout(r, 300));
      await reader.query(`SET statement_timeout = '4s'`);
      await reader.query(`SELECT set_config('app.current_tenant_id', $1, false)`, [B.tenantId]);
      const read = await reader.query(`SELECT count(*) FROM kpi_daily_facts WHERE date = $1`, [today]).then(
        () => 'read',
        (e: unknown) => String(e),
      );
      expect(read).toBe('read');
      expect(await drop).toEqual({ dropped: 0, busy: 1 });
      expect(performance.now() - t0).toBeLessThan(3_000);
      await long.query('COMMIT');
      // the next night it goes
      const exists = async () => n0(await c.query(`SELECT to_regclass($1) IS NOT NULL AS n`, [`public.${name}`]));
      expect(await exists()).toBe(true);
      expect(
        await app(A.tenantId, async (a) =>
          n0(
            await a.query('SELECT dropped n FROM drop_kpi_fact_partitions_before($1::date)', [monthsBefore(today, 61)]),
          ),
        ),
      ).toBeGreaterThanOrEqual(1);
      expect(await exists()).toBe(false);
    } finally {
      await long.end().catch(() => undefined);
      await reader.end();
    }
  });

  it('S2 an organization that does not operate: the backfill runs for it, and its old GPS figures go', async () => {
    const ret = h.app.get(FactsRetention);
    const job = h.app.get(InsightsFactsJob);
    const X = await seedTestTenant(h, 'B3SX');
    const day = monthsBefore(today, 16);
    await c.query(`SELECT ensure_kpi_fact_partitions($1::date, 1)`, [monthOf(day)]);
    await c.query(
      `INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, distance_km) VALUES ($1, $2, $3, 'LIVE', 5)`,
      [X.tenantId, X.userId, day],
    );
    const km = async () =>
      Number(
        (await c.query(`SELECT count(distance_km) AS n FROM kpi_daily_facts WHERE tenant_id = $1`, [X.tenantId]))
          .rows[0].n,
      );
    ret.limits.deletes = true;
    try {
      await h.owner.tenant.update({ where: { id: X.tenantId }, data: { status: 'SUSPENDED' } });
      const r1 = await job.runTenant(X.tenantId, { day: today, hhmm: '03:00' });
      expect(r1.stepsFailed ?? 0).toBe(0);
      const [s] = (
        await c.query(`SELECT backfill_done_at IS NOT NULL AS done FROM kpi_fact_state WHERE tenant_id = $1`, [
          X.tenantId,
        ])
      ).rows;
      expect(s.done).toBe(true);
      // the night after the backfill is done the month gets its node sums and loses the GPS figures of its people (the
      // purge functions read the organization's real day: the nights are run on it, the night's mark taken back)
      for (let n = 2; n <= 3 && (await km()) > 0; n++) {
        await c.query(`UPDATE kpi_fact_state SET retention_day = current_date - 2 WHERE tenant_id = $1`, [X.tenantId]);
        await job.runTenant(X.tenantId, { day: today, hhmm: '03:00' });
      }
      expect(await km()).toBe(0);
    } finally {
      ret.limits.deletes = RETENTION.deletes;
    }
  }, 240_000);

  it('S2 node sums that cannot be made (a person-day set aside) wait at most RETENTION.waitDays nights, then the deletion wins', async () => {
    const ret = h.app.get(FactsRetention);
    const job = h.app.get(InsightsFactsJob);
    const Y = await seedTestTenant(h, 'B3SY');
    const T = Y.tenantId;
    const day = monthsBefore(today, 16);
    await c.query(`SELECT ensure_kpi_fact_partitions($1::date, 1)`, [monthOf(day)]);
    await c.query(
      `INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, distance_km) VALUES ($1, $2, $3, 'LIVE', 5)`,
      [T, Y.userId, day],
    );
    await c.query(
      `INSERT INTO kpi_fact_state (tenant_id, backfill_from, backfill_until, backfill_done_at, productive_done_at, retention_day)
       VALUES ($1, $2::date - 500, $2::date - 500, now(), now(), $2::date - 2)
       ON CONFLICT (tenant_id) DO UPDATE SET backfill_done_at = now(), productive_done_at = now(),
                                             retention_day = EXCLUDED.retention_day`,
      [T, today],
    );
    await c.query(`INSERT INTO kpi_set_aside_days (tenant_id, user_id, date, retry_on) VALUES ($1, $2, $3, $4)`, [
      T,
      Y.managerId,
      addDays(day, 2),
      addDays(today, 30),
    ]);
    const km = async () =>
      Number(n0(await c.query(`SELECT count(distance_km) AS n FROM kpi_daily_facts WHERE tenant_id = $1`, [T])));
    ret.limits.deletes = true;
    const nights: Record<string, number>[] = [];
    try {
      // night n of the wait: the step began to wait n − 1 days ago (the purge functions read the organization's real
      // day, so every night runs on it and the start of the wait is moved back)
      for (let n = 1; n <= RETENTION.waitDays + 1; n++) {
        if (n > 1)
          await c.query(
            `UPDATE kpi_fact_state SET retention_day = current_date - 2, retention_waiting_since = $2::date WHERE tenant_id = $1`,
            [T, addDays(today, 1 - n)],
          );
        nights.push(await job.runTenant(T, { day: today, hhmm: '03:00', only: ['retention'] }));
      }
    } finally {
      ret.limits.deletes = RETENTION.deletes;
    }
    for (const r of nights.slice(0, RETENTION.waitDays)) expect(r).toMatchObject({ nodeMonthsWaiting: 1 });
    expect(nights[RETENTION.waitDays]).toMatchObject({ nodeMonthsSkipped: 1 });
    expect(nights[RETENTION.waitDays]!.nodeMonthsWaiting).toBeUndefined();
    expect(await km()).toBe(0);
    expect(
      Number(
        n0(
          await c.query(`SELECT count(*) AS n FROM kpi_node_months WHERE tenant_id = $1 AND month = $2`, [
            T,
            monthOf(day),
          ]),
        ),
      ),
    ).toBe(0);
    const [st] = (
      await c.query(`SELECT retention_waiting_since::text AS since FROM kpi_fact_state WHERE tenant_id = $1`, [T])
    ).rows;
    expect(st.since).toBeNull();
  }, 240_000);

  for (const bad of [5, 45])
    it(`M1 ${bad} person-days set aside by the backfill fail again: the job of the next day is never a failure`, async () => {
      const job = h.app.get(InsightsFactsJob);
      const f = h.app.get(FactsService);
      const R = await seedTestTenant(h, 'B3SR');
      const T = R.tenantId;
      const real = new Date();
      const day = addDays(new Date(real.getTime() + 5.5 * 3.6e6).toISOString().slice(0, 10), bad === 5 ? 1 : 2);
      await c.query(
        `INSERT INTO kpi_fact_state (tenant_id, rollover_day, backfill_from, backfill_until, backfill_done_at, productive_done_at)
         VALUES ($1, $2::date - 1, $2::date - 401, $2::date - 401, now(), now())
         ON CONFLICT (tenant_id) DO UPDATE SET rollover_day = EXCLUDED.rollover_day, backfill_done_at = now(),
                                               productive_done_at = now()`,
        [T, day],
      );
      await c.query(`DELETE FROM kpi_dirty_marks WHERE tenant_id = $1`, [T]);
      await c.query(
        `INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
         SELECT $1, $2, $3::date - g, 'failed:range:backfill' FROM generate_series(10, 9 + $4::int) g`,
        [T, R.managerId, day, bad],
      );
      const badDay = addDays(day, -9);
      const write = f.write.bind(f);
      vi.spyOn(f, 'write').mockImplementation((tx, x, o) =>
        o.userIds?.some((u, i) => u === R.managerId && o.days[i]! < badDay)
          ? Promise.reject(new Error('bad person-day'))
          : write(tx, x, o),
      );
      const run = job.run.bind(job);
      vi.spyOn(job, 'run').mockImplementation((x) => run({ ...x, tenantId: T })); // an installation with this one organization
      const s = new InProcessJobScheduler(
        [job],
        h.app.get(APP_CONFIG),
        h.app.get(PrismaService),
        h.app.get(PlatformAuditService),
      );
      vi.useFakeTimers({ toFake: ['Date'] });
      const runs: { status: string; summary: Record<string, number> | null }[] = [];
      for (let m = 11; m <= 12 * 60; m += m < 90 ? 5 : 30) {
        const hhmm = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        vi.setSystemTime(new Date(`${day}T${hhmm}:00+05:30`));
        if (hhmm === '09:01')
          await c.query(
            `INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason) VALUES ($1, $2, $3::date - 3, 'visits')`,
            [T, R.userId, day],
          );
        const before = new Date();
        await s.tick();
        const r = (
          await c.query(
            `SELECT status, summary FROM platform_job_runs WHERE job_key = 'insights.facts' AND run_for = $1
              AND started_at >= $2 ORDER BY started_at DESC LIMIT 1`,
            [day, before],
          )
        ).rows[0];
        if (r) runs.push(r);
      }
      vi.useRealTimers();
      expect(runs.length).toBeGreaterThan(10);
      expect(runs.filter((r) => r.status === 'FAILED')).toEqual([]);
      expect(runs.every((r) => !r.summary?.failed)).toBe(true);
      const [x] = (
        await c.query(
          `SELECT (SELECT count(*)::int FROM kpi_daily_facts WHERE tenant_id = $1 AND user_id = $2 AND date = $3::date - 3
                     AND computed_at > now() - interval '1 hour') AS changed,
                  (SELECT count(*)::int FROM kpi_dirty_marks WHERE tenant_id = $1 AND reason NOT LIKE 'failed:%') AS open,
                  (SELECT count(*)::int FROM kpi_dirty_marks WHERE tenant_id = $1 AND reason LIKE 'failed:%') AS aside,
                  (SELECT count(*)::int FROM kpi_daily_facts WHERE tenant_id = $1 AND date = $3::date) AS today,
                  (SELECT count(*)::int FROM kpi_set_aside_days WHERE tenant_id = $1 AND retry_on > $3::date) AS later`,
          [T, R.userId, day],
        )
      ).rows;
      // the fresh mark of 09:01 is written, every person-day of today has its facts, the bad days wait for a later day
      expect(x).toEqual({ changed: 1, open: 0, aside: bad, today: expect.any(Number), later: bad });
      expect(x.today).toBeGreaterThan(0);
      // the job's summary says so, so that somebody notices
      expect(runs.some((r) => (r.summary?.setAsideOpen ?? 0) === bad)).toBe(true);
      if (bad > 10) expect(runs.some((r) => r.summary?.setAsideStopped)).toBe(true);
      // the same bad day waits longer each time it was due and failed again: 1, 2, 4 … days (second look: a try counts
      // once the day is due, the next organization day here); the day tried again is the one with the most tries,
      // whichever mark the step takes first (third look)
      await c.query(
        `UPDATE kpi_dirty_marks SET reason = 'range:retry:backfill' WHERE tenant_id = $1 AND reason LIKE 'failed:%'`,
        [T],
      );
      const next = addDays(day, 1);
      await h.app.get(PrismaService).withTenant(T, (tx) => f.setAsideOldest(tx, T, next));
      const [y] = (
        await c.query(
          `SELECT tries, (retry_on - $2::date)::int AS wait FROM kpi_set_aside_days WHERE tenant_id = $1 ORDER BY tries DESC, date LIMIT 1`,
          [T, next],
        )
      ).rows;
      expect(y).toEqual({ tries: 2, wait: 2 });
    }, 300_000);

  it('M1 a new mark that fails still fails the run once setAsideMax is reached', async () => {
    const job = h.app.get(InsightsFactsJob);
    const f = h.app.get(FactsService);
    const N = await seedTestTenant(h, 'B3SN');
    const T = N.tenantId;
    await c.query(`DELETE FROM kpi_dirty_marks WHERE tenant_id = $1`, [T]);
    await c.query(
      `INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
       SELECT $1, $2, $3::date - g, 'visits' FROM generate_series(1, 12) g`,
      [T, N.managerId, today],
    );
    const write = f.write.bind(f);
    vi.spyOn(f, 'write').mockImplementation((tx, x, o) =>
      o.userIds?.includes(N.managerId) ? Promise.reject(new Error('bad person-day')) : write(tx, x, o),
    );
    const r = await job.runTenant(T, { day: today, hhmm: '10:00', only: ['marks'] });
    expect(r.stepsFailed).toBe(1);
  });

  it('S1 (code) productive: a task that closes while the visit is completed at the same moment', async () => {
    const T = A.tenantId;
    const vw = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'visit', isPublished: true },
    });
    const states = (vw.definition as { states: { code: string; category: string }[] }).states;
    const vDone = states.find((x) => x.category === 'DONE')!.code;
    const vOpen = states.find((x) => x.category !== 'DONE')!.code;
    const tw = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'task', isPublished: true },
    });
    const tDone = (tw.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === 'DONE',
    )!.code;
    const vid = randomUUID();
    const vday = addDays(today, -1);
    await h.owner.visit.create({
      data: {
        id: vid,
        tenantId: T,
        customerId: A.customerIds[0]!,
        userId: A.userId,
        plannedDate: D(vday),
        status: vOpen,
        workflowVersion: vw.version,
        productive: false,
      },
    });
    const tid = randomUUID();
    await h.owner.task.create({
      data: {
        tenantId: T,
        id: tid,
        batchId: randomUUID(),
        title: 'linked',
        categoryCode: 'GENERAL',
        dueAt: new Date(`${today}T18:00:00+05:30`),
        assigneeUserId: A.userId,
        status: 'SUBMITTED',
        workflowVersion: tw.version,
        visitId: vid,
      } as never,
    });
    // the completion holds the visit (it wrote productive_base before it read the tasks: the task was not done yet)
    const completion = new pg.Client({ connectionString: inject('ownerUrl') });
    await completion.connect();
    try {
      await completion.query('BEGIN');
      await completion.query(
        `UPDATE visits SET status = $2, completed_at = now(), productive = false, productive_base = false,
                productive_rule = 'OUTCOME_OR_TASK' WHERE id = $1`,
        [vid, vDone],
      );
      // meanwhile the task closes and asks for the visit again
      const prisma = h.app.get(PrismaService);
      const policy = h.app.get(PolicyService);
      const closing = prisma.withTenant(T, async (tx) => {
        await tx.task.update({ where: { id: tid }, data: { status: tDone } });
        return recheckProductive(tx, policy, T, [vid], { bump: true });
      });
      await new Promise((r) => setTimeout(r, 400));
      await completion.query('COMMIT');
      expect(await closing).toEqual([vid]);
    } finally {
      await completion.end();
    }
    expect(await h.owner.visit.findUniqueOrThrow({ where: { id: vid } })).toMatchObject({ productive: true });
  });

  // ───────────────────────────── second look (a27d68e, 2026-12-30) ─────────────────────────────

  /** an organization with a filled backfill and one old GPS day of person `u` */
  const oldGps = async (prefix: string, months: number) => {
    const X = await seedTestTenant(h, prefix);
    const day = monthsBefore(today, months);
    await c.query(`SELECT ensure_kpi_fact_partitions($1::date, 1)`, [monthOf(day)]);
    await c.query(
      `INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, distance_km) VALUES ($1, $2, $3, 'LIVE', 5)`,
      [X.tenantId, X.userId, day],
    );
    await c.query(
      `INSERT INTO kpi_fact_state (tenant_id, backfill_from, backfill_until, backfill_done_at, productive_done_at, retention_day)
       VALUES ($1, $2::date - 500, $2::date - 500, now(), now(), $2::date - 2)
       ON CONFLICT (tenant_id) DO UPDATE SET backfill_done_at = now(), productive_done_at = now(),
                                             retention_day = EXCLUDED.retention_day`,
      [X.tenantId, today],
    );
    return { X, day };
  };
  const kmOf = async (T: string) =>
    Number(n0(await c.query(`SELECT count(distance_km) AS n FROM kpi_daily_facts WHERE tenant_id = $1`, [T])));
  /** night n of a wait: the wait (if it runs) began n − 1 days ago; every night runs on the real day */
  const night = async (T: string, n: number) => {
    if (n > 1)
      await c.query(
        `UPDATE kpi_fact_state SET retention_day = current_date - 2,
                retention_waiting_since = CASE WHEN retention_waiting_since IS NULL THEN NULL ELSE $2::date END
          WHERE tenant_id = $1`,
        [T, addDays(today, 1 - n)],
      );
    return h.app.get(InsightsFactsJob).runTenant(T, { day: today, hhmm: '03:00', only: ['retention'] });
  };

  it('M1 (second look) a person-day set aside 40 times: the next retry is capped, at most one try per day', async () => {
    const day = addDays(today, -3);
    const aside = () =>
      h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) => tx.$executeRaw(setAsideSql(A.tenantId, [A.managerId], [day], today)));
    const row = async () =>
      (
        await c.query<{ tries: number; r: string }>(
          `SELECT tries, retry_on::text AS r FROM kpi_set_aside_days WHERE tenant_id = $1 AND user_id = $2 AND date = $3`,
          [A.tenantId, A.managerId, day],
        )
      ).rows[0];
    await c.query(
      `INSERT INTO kpi_set_aside_days (tenant_id, user_id, date, tries, retry_on) VALUES ($1, $2, $3, 40, $4)`,
      [A.tenantId, A.managerId, day, today],
    );
    await aside();
    expect(await row()).toEqual({ tries: 41, r: addDays(today, 32) });
    // six more failed changes of the same day before it is due again: no try counted, the day stays
    for (let i = 0; i < 6; i++) await aside();
    expect(await row()).toEqual({ tries: 41, r: addDays(today, 32) });
    // a day set aside for the first time is due the next organization day, and a second failure today changes nothing
    await c.query(`DELETE FROM kpi_set_aside_days WHERE tenant_id = $1`, [A.tenantId]);
    await aside();
    await aside();
    expect(await row()).toEqual({ tries: 1, r: addDays(today, 1) });
    // a request that writes the facts of the day (refresh) takes it out of the set-aside days (the seed's year of marks
    // of this person is more than a request calculates)
    await c.query(`DELETE FROM kpi_dirty_marks WHERE tenant_id = $1 AND user_id = $2`, [A.tenantId, A.managerId]);
    await c.query(`INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason) VALUES ($1, $2, $3, 'visits')`, [
      A.tenantId,
      A.managerId,
      day,
    ]);
    await h.app.get(FactsService).refresh(A.tenantId, [A.managerId], today);
    expect(
      Number(
        n0(
          await c.query(
            `SELECT count(*) AS n FROM kpi_dirty_marks WHERE tenant_id = $1 AND user_id = $2 AND date = $3`,
            [A.tenantId, A.managerId, day],
          ),
        ),
      ),
    ).toBe(0);
    expect(await row()).toBeUndefined();
  });

  it('S1 (second look) deletion off: the nights do not count — the month waits, nothing is skipped, then it is written', async () => {
    const { X, day } = await oldGps('B3SW', 14);
    const T = X.tenantId;
    const ret = h.app.get(FactsRetention);
    ret.limits.deletes = false;
    await c.query(`INSERT INTO kpi_set_aside_days (tenant_id, user_id, date, retry_on) VALUES ($1, $2, $3, $4)`, [
      T,
      X.managerId,
      day,
      addDays(today, 30),
    ]);
    // a clock left from an earlier night is reset while deletion is off (it starts afresh when deletion is switched on)
    await c.query(`UPDATE kpi_fact_state SET retention_waiting_since = $2::date - 30 WHERE tenant_id = $1`, [T, today]);
    const out = [];
    for (let n = 1; n <= RETENTION.waitDays + 1; n++) out.push(await night(T, n));
    for (const r of out) expect(r).toEqual({ nodeMonthsWaiting: 1 });
    const st = async (): Promise<{ since: string | null; m: string | null } | undefined> =>
      (
        await c.query<{ since: string | null; m: string | null }>(
          `SELECT retention_waiting_since::text AS since, node_months_through::text AS m FROM kpi_fact_state
            WHERE tenant_id = $1`,
          [T],
        )
      ).rows[0];
    expect(await st()).toEqual({ since: null, m: null });
    await c.query(`DELETE FROM kpi_set_aside_days WHERE tenant_id = $1`, [T]);
    expect((await night(T, 1)).nodeMonthsSkipped).toBeUndefined();
    expect((await st())!.m! >= monthOf(day)).toBe(true);
    expect(await kmOf(T)).toBe(1); // nothing deleted while deletion is off
    ret.limits.deletes = RETENTION.deletes;
  }, 240_000);

  it('S2 (second look) the node sums of a month fail every night: after the wait the deletion still comes', async () => {
    const { X } = await oldGps('B3SE', 16);
    const T = X.tenantId;
    const ret = h.app.get(FactsRetention);
    vi.spyOn(ret, 'writeNodeMonths').mockRejectedValue(new Error('cannot be calculated'));
    ret.limits.deletes = true;
    const out: Record<string, number>[] = [];
    try {
      for (let n = 1; n <= RETENTION.waitDays + 1; n++) out.push(await night(T, n));
    } finally {
      ret.limits.deletes = RETENTION.deletes;
    }
    for (const r of out) expect(r.stepsFailed).toBeUndefined();
    for (const r of out.slice(0, RETENTION.waitDays)) expect(r).toMatchObject({ nodeMonthsWaiting: 1 });
    expect(out[RETENTION.waitDays]).toMatchObject({ nodeMonthsSkipped: expect.any(Number) });
    expect(await kmOf(T)).toBe(0);
  }, 240_000);

  it('a correction nobody calculates (an organization that does not operate) holds the month back one night, then its sums are written', async () => {
    const { X, day } = await oldGps('B3SN', 16);
    const T = X.tenantId;
    await c.query(`DELETE FROM kpi_dirty_marks WHERE tenant_id = $1`, [T]);
    await c.query(`INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason) VALUES ($1, $2, $3, 'visits')`, [
      T,
      X.managerId,
      day,
    ]);
    const ret = h.app.get(FactsRetention);
    ret.limits.deletes = true;
    try {
      expect(await night(T, 1)).toEqual({ nodeMonthsWaiting: 1 });
      expect(await kmOf(T)).toBe(1);
      const r = await night(T, 2);
      expect(r).toMatchObject({ gpsDaysEmptied: 1 });
      expect(r.nodeMonthsSkipped).toBeUndefined();
      expect(await kmOf(T)).toBe(0);
    } finally {
      ret.limits.deletes = RETENTION.deletes;
    }
  }, 240_000);

  it('L (second look) person-days set aside go with the facts of their day; the step is late, with the budget of the round', async () => {
    const { X } = await oldGps('B3SL', 30);
    const T = X.tenantId;
    const old = monthsBefore(today, 30);
    await c.query(
      `INSERT INTO kpi_set_aside_days (tenant_id, user_id, date, retry_on) VALUES ($1, $2, $3, $4), ($1, $2, $5, $4)`,
      [T, X.managerId, old, addDays(today, 30), addDays(today, -2)],
    );
    // third look: the marks of both days, as the step that set them aside left them
    await c.query(
      `INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason) VALUES ($1, $2, $3, 'failed:visits'), ($1, $2, $4, 'failed:visits')`,
      [T, X.managerId, old, addDays(today, -2)],
    );
    const ret = h.app.get(FactsRetention);
    ret.limits.deletes = true;
    try {
      // the old set-aside day makes its month wait first (its node sums cannot be made): run the wait out
      let r: Record<string, number> = {};
      for (let n = 1; n <= RETENTION.waitDays + 1 && !r.setAsideDaysPurged; n++) r = await night(T, n);
      expect(r.setAsideDaysPurged).toBe(1);
    } finally {
      ret.limits.deletes = RETENTION.deletes;
    }
    const left = await c.query(`SELECT date::text AS d FROM kpi_set_aside_days WHERE tenant_id = $1`, [T]);
    expect(left.rows).toEqual([{ d: addDays(today, -2) }]);
    // … and its mark with it: the rollover would give the purged day back every night (third look)
    const marks = await c.query(
      `SELECT date::text AS d FROM kpi_dirty_marks WHERE tenant_id = $1 AND reason LIKE 'failed:%'`,
      [T],
    );
    expect(marks.rows).toEqual([{ d: addDays(today, -2) }]);
    // a round whose budget is spent: the organization waits for the next round, which begins with it
    const round = { startedMs: performance.now() - 10 * RETENTION.budgetMs, worked: true };
    const none = () => Promise.reject(new Error('no transaction expected'));
    expect(await ret.run(none as never, T, today, '03:00', round)).toEqual({});
    expect(round).toMatchObject({ stoppedAt: T, stoppedWorked: false });
  }, 240_000);

  it('M1 (third look) a part that throws after the budget is spent still records where the round stopped; retention before backfill', async () => {
    const steps = Reflect.get(h.app.get(InsightsFactsJob), 'steps') as { key: string; order: number }[];
    const order = (k: string) => steps.find((x) => x.key === k)!.order;
    expect(order('retention')).toBeLessThan(order('backfill'));
    const X = await seedTestTenant(h, 'B3TM');
    const T = X.tenantId;
    const back = h.app.get(FactsBackfill);
    const ret = h.app.get(FactsRetention);
    const was = [back.limits.budgetMs, ret.limits.budgetMs] as const;
    const fresh = () => ({ startedMs: performance.now(), worked: false as boolean });
    const tx: StepTx = (fn) => h.app.get(PrismaService).withTenant(T, fn);
    try {
      back.limits.budgetMs = 50;
      ret.limits.budgetMs = 50;
      ret.limits.deletes = true;
      // the slow error: the part uses the budget up, then throws
      const slow = async () => {
        await new Promise((r) => setTimeout(r, 80));
        throw new Error('slow and wrong');
      };
      vi.spyOn(back as unknown as { productive: () => Promise<unknown> }, 'productive').mockImplementation(slow);
      const r1 = fresh();
      await expect(back.run(tx, T, today, new Date(), r1)).rejects.toThrow('slow and wrong');
      expect(r1).toMatchObject({ stoppedAt: T, stoppedWorked: true });

      await c.query(
        `INSERT INTO kpi_fact_state (tenant_id, retention_day) VALUES ($1, current_date - 2)
         ON CONFLICT (tenant_id) DO UPDATE SET retention_day = EXCLUDED.retention_day`,
        [T],
      );
      vi.spyOn(ret as unknown as { nodeMonths: () => Promise<unknown> }, 'nodeMonths').mockImplementation(slow);
      const r2 = fresh();
      await expect(ret.run(tx, T, today, '03:00', r2)).rejects.toThrow('slow and wrong');
      expect(r2).toMatchObject({ stoppedAt: T, stoppedWorked: true });
    } finally {
      vi.restoreAllMocks();
      [back.limits.budgetMs, ret.limits.budgetMs] = was;
      ret.limits.deletes = RETENTION.deletes;
    }
  }, 120_000);

  it('S2 (third look) a wait that would start after today starts today, and is stored so', async () => {
    const { X } = await oldGps('B3TW', 16);
    const T = X.tenantId;
    const ret = h.app.get(FactsRetention);
    vi.spyOn(ret, 'writeNodeMonths').mockRejectedValue(new Error('cannot be calculated'));
    ret.limits.deletes = true;
    try {
      await c.query(
        `UPDATE kpi_fact_state SET retention_day = current_date - 2, retention_waiting_since = $2::date WHERE tenant_id = $1`,
        [T, addDays(today, 20)],
      );
      expect(await night(T, 1)).toMatchObject({ nodeMonthsWaiting: 1 });
      const [s] = (
        await c.query(`SELECT retention_waiting_since::text AS d FROM kpi_fact_state WHERE tenant_id = $1`, [T])
      ).rows;
      expect(s).toEqual({ d: today });
      // so the rule's nights count from today: the night after them passes the month
      for (let n = 2; n <= RETENTION.waitDays; n++) await night(T, n);
      expect(await night(T, RETENTION.waitDays + 1)).toMatchObject({ nodeMonthsSkipped: expect.any(Number) });
    } finally {
      vi.restoreAllMocks();
      ret.limits.deletes = RETENTION.deletes;
    }
  }, 240_000);
});
