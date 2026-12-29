import pg from 'pg';
import { inject } from 'vitest';
import { createHarness, describeDb, type Harness } from '../support/harness.js';

/** B3d (PHASE11_CONTRACT §2.6): backfill, retention, monthly node sums, productive again when a task closes. */
describeDb('Phase 11 B3d — backfill, retention, node months, productive', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  }, 120_000);
  afterAll(async () => {
    await h?.close();
  });

  it.each([
    ['ensure_kpi_fact_partitions', 'kpi_daily_facts_p', 36],
    ['ensure_location_partitions', 'location_samples_p', 24],
  ])('two sessions that create the same new partitions at once both succeed (%s)', async (fn, prefix) => {
    // months ahead that no step has created: 12 sessions of the API role at the same moment. The facts' function takes
    // at most 12 months ahead (B3c audit S5); the B3c spec uses +8..+10, this one +4..+6
    const ahead = new Date();
    ahead.setUTCDate(1);
    ahead.setUTCMonth(ahead.getUTCMonth() + 4);
    const from = fn === 'ensure_location_partitions' ? '2032-03-01' : ahead.toISOString().slice(0, 10);
    const clients = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const x = new pg.Client({ connectionString: inject('appUrl') });
        await x.connect();
        await x.query(`SET statement_timeout = '30s'`);
        return x;
      }),
    );
    try {
      const r = await Promise.allSettled(clients.map((x) => x.query(`SELECT ${fn}('${from}'::date, 3) AS n`)));
      expect(r.filter((x) => x.status === 'rejected').map((x) => String(x.reason))).toEqual([]);
      const made = r.map((x) => (x.status === 'fulfilled' ? Number(x.value.rows[0].n) : 0));
      expect(made.reduce((a, b) => a + b, 0)).toBe(3);
    } finally {
      await Promise.all(clients.map((x) => x.end()));
    }
    const names = [0, 1, 2].map((k) => {
      const m = new Date(`${from}T00:00:00Z`);
      m.setUTCMonth(m.getUTCMonth() + k);
      return `${prefix}${m.toISOString().slice(0, 7).replace('-', '')}`;
    });
    const [t] = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_class WHERE relname = ANY(${names})`;
    expect(Number(t!.n)).toBe(3);
  });
});
