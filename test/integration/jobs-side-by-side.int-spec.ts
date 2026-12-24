import pg from 'pg';
import { inject } from 'vitest';
import { JobScheduler } from '../../src/jobs/scheduled-job.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

/** The jobs that work organization by organization under a session lock, at the same time and with a small pool. */
describeDb('Jobs side by side: each has its own session lock, the pool stays free for requests', () => {
  const KEYS = ['insights.facts', 'files.maintenance', 'field.maintenance', 'planning.maintenance'];
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let sql: pg.Client;

  beforeAll(async () => {
    h = await createHarness({ DB_POOL_MAX: '3' });
    A = await seedTestTenant(h, 'SBS');
    sql = new pg.Client({ connectionString: inject('ownerUrl') });
    await sql.connect();
  });
  afterAll(async () => {
    await sql?.end();
    await h?.close();
  });

  it('all of them finish for the same organization while people sign in; no lock and no connection is left', async () => {
    const jobs = h.app.get(JobScheduler);
    const sessions = async () =>
      (
        await sql.query<{ locks: number; open: number }>(
          `SELECT (SELECT count(*)::int FROM pg_locks l JOIN pg_database d ON d.oid = l.database
                    WHERE l.locktype = 'advisory' AND d.datname = current_database()) AS locks,
                  (SELECT count(*)::int FROM pg_stat_activity
                    WHERE datname = current_database() AND usename = $1) AS open`,
          [new URL(inject('appUrl')).username],
        )
      ).rows[0]!;
    const peak = { locks: 0, open: 0 };
    let done = false;
    const watch = (async () => {
      while (!done) {
        const s = await sessions();
        peak.locks = Math.max(peak.locks, s.locks);
        peak.open = Math.max(peak.open, s.open);
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    for (let round = 0; round < 3; round++) {
      const [runs] = await Promise.all([
        Promise.all(KEYS.map((k) => jobs.runNow(k, { trigger: 'MANUAL', tenantId: A.tenantId, wait: true }))),
        Promise.all(Array.from({ length: 6 }, () => webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD))),
      ]);
      for (const r of runs)
        expect(r, JSON.stringify(r)).toMatchObject({
          status: 'SUCCEEDED',
          summary: { organizations: 1, failed: 0, skipped: 0 },
        });
    }
    done = true;
    await watch;
    expect(peak.locks).toBeGreaterThan(1); // they really ran at the same time
    expect(peak.open).toBeLessThanOrEqual(3 + KEYS.length); // the pool, and one connection per job that holds a lock
    await vi.waitFor(async () => expect((await sessions()).locks).toBe(0), 3_000);
  }, 90_000);
});
