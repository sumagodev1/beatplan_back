import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { logger } from '../../src/common/logging/logger.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { WriteTransactionAge } from '../../src/prisma/write-transaction-age.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  syncOp,
} from '../support/harness.js';

/** An open write transaction anywhere on the server holds back the pull of every phone: it is measured and logged. */
describeDb('Age of the oldest write transaction', () => {
  let h: Harness;
  let age: WriteTransactionAge;
  let config: AppConfig;
  let other: pg.Client;
  beforeAll(async () => {
    h = await createHarness();
    age = h.app.get(WriteTransactionAge);
    config = h.app.get<AppConfig>(APP_CONFIG);
    config.DB_WRITE_TX_WARN_SECONDS = 30;
  });
  beforeEach(async () => {
    // another database of the same server, as another product or a forgotten psql would have
    const url = new URL(inject('ownerUrl'));
    url.pathname = '/postgres';
    other = new pg.Client({ connectionString: url.href, application_name: 'other-product' });
    await other.connect();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    h.pullWaits = true;
    await other.end();
  });
  afterAll(() => h?.close());

  const write = async () => {
    await other.query('BEGIN');
    await other.query('SELECT pg_current_xact_id()');
    // it holds something back only when a later transaction has ended
    await h.owner.$queryRaw`SELECT pg_current_xact_id()::text`;
  };
  const T0 = Date.UTC(2027, 0, 1);

  it('a transaction in another database counts; one line at 30 s, one with alert at 120 s, then every five minutes', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const lines = () => warn.mock.calls.filter((c) => String(c[1]).startsWith('a write transaction is open'));
    await write();
    const xid = (await other.query<{ x: string }>('SELECT pg_current_xact_id()::text AS x')).rows[0]!.x;
    await vi.waitFor(
      async () => {
        const r = await other.query<{ x: string }>('SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x');
        expect(r.rows[0]!.x).toBe(xid);
      },
      { timeout: 20_000, interval: 50 },
    );
    expect(await age.check(T0)).toBeLessThan(25);
    await age.check(T0 + 29_000);
    expect(lines()).toHaveLength(0);
    expect(await age.check(T0 + 31_000)).toBe(31);
    await age.check(T0 + 60_000);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]![0]).toMatchObject({ seconds: 31, xid });
    expect(lines()[0]![0]).not.toHaveProperty('alert');
    await age.check(T0 + 121_000);
    await age.check(T0 + 200_000);
    expect(lines()).toHaveLength(2);
    expect(lines()[1]![0]).toMatchObject({ alert: true, seconds: 121 });
    await age.check(T0 + 422_000);
    expect(lines()).toHaveLength(3);
    const status = '/api/v1/platform/system/status';
    const root = await platformLogin(h);
    const seen = await h.http().get(status).set(root.headers).expect(200);
    expect(seen.body.data.database).toEqual({ oldestWriteTransactionSeconds: 422, warnSeconds: 30, alertSeconds: 120 });
    // nobody else learns when the server is under strain
    await h.http().get(status).expect(401);
    for (const role of ['PLATFORM_VIEWER', 'PLATFORM_SUPPORT'])
      await h
        .http()
        .get(status)
        .set((await platformLogin(h, [role])).headers)
        .expect(403);
    const ready = await h.http().get('/api/v1/health/ready').expect(200);
    expect(ready.body.data).toEqual({ status: 'ready', checks: { database: 'up' } });
    await other.query('ROLLBACK');
    expect(await age.check(T0 + 430_000)).toBeLessThan(422);
  });

  it('a transaction that only reads holds nothing back and does not count', async () => {
    await other.query('BEGIN');
    await other.query('SELECT 1');
    const pid = (await other.query<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p;
    const [r] = await h.owner.$queryRaw<{ x: string | null }[]>`
      SELECT backend_xid::text AS x FROM pg_stat_activity WHERE pid = ${pid}`;
    expect(r!.x).toBeNull();
    await other.query('ROLLBACK');
  });

  it('test harness: a pull waits for open transactions; a test that wants to see the delay switches it off', async () => {
    const A = await seedTestTenant(h, 'WTA');
    const s = await login(h, A.code);
    await write();
    const id = randomUUID();
    const operations = [syncOp({ entity: 'customer', op: 'CREATE', entityId: id, payload: { name: 'New shop' } })];
    await h.http().post('/api/v1/mobile/sync/push').set(s.headers).send({ operations }).expect(200);
    const pulled = async () => {
      const r = await h.http().get('/api/v1/mobile/sync/pull?dataset=customers').set(s.headers).expect(200);
      return (r.body.data.changes as { id: string }[]).some((c) => c.id === id);
    };
    h.pullWaits = false;
    expect(await pulled()).toBe(false);
    h.pullWaits = true;
    const waiting = pulled();
    await new Promise((ok) => setTimeout(ok, 300));
    await other.query('COMMIT');
    expect(await waiting).toBe(true);
  });
});
