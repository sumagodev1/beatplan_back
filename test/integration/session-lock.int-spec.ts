import { spawn } from 'node:child_process';
import pg from 'pg';
import { afterEach, vi } from 'vitest';
import { logger } from '../../src/common/logging/logger.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

/** Review M1: the connection that holds the session lock of a job is closed by the database. */
describeDb('Session lock — the database closes its connection while the job works', () => {
  let h: Harness;
  let tenantId: string;
  beforeAll(async () => {
    h = await createHarness();
    tenantId = (await seedTestTenant(h, 'LOCK')).tenantId;
  });
  afterAll(async () => h?.close());

  const run = (when: string, script = 'session-lock-child', env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: Record<string, unknown> | null; err: string }>((ok) => {
      const child = spawn(process.execPath, ['--import', 'tsx', `test/support/${script}.ts`, tenantId, when], {
        env: { ...process.env, LOG_LEVEL: 'silent', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (err += b.toString()));
      child.on('close', (code) => {
        const line = out.trim().split('\n').at(-1);
        ok({ code, out: line ? (JSON.parse(line) as Record<string, unknown>) : null, err });
      });
    });

  it('control: without the loss the same write is saved', async () => {
    const r = await run('control');
    expect(r.out, r.err).toMatchObject({ closed: null, out: 'committed', again: 'ok' });
    expect(r.out!.written).toBeGreaterThan(0);
  });

  it('the scheduler ticks while the database cannot be reached: the process lives on', async () => {
    const r = await run('tick', 'scheduler-child', { DATABASE_URL: 'postgresql://nobody:x@127.0.0.1:9/none' });
    expect(r.out, r.err).toEqual({ alive: true });
    expect(r.code).toBe(0);
  });

  it.each([
    ['idle', 'finished'],
    ['before-write', 'SessionLockLostError'],
    ['before-commit', 'SessionLockLostError'],
  ])('%s: the process lives on, nothing is written without the lock, the next run gets it', async (when, out) => {
    const r = await run(when);
    expect(r.out, r.err).toEqual({ closed: 1, out, again: 'ok', written: 0 });
    expect(r.code).toBe(0);
  });

  // ───────────────────────────── second review ─────────────────────────────

  const pgQuery = pg.Client.prototype.query as unknown as (...a: unknown[]) => unknown;
  const textOf = (q: unknown) => (typeof q === 'string' ? q : ((q as { text?: string } | null)?.text ?? ''));
  /** Every statement of the connection that holds a session lock, and the connection itself. */
  function watchLock(each: (text: string, answer: Promise<unknown>) => void = () => undefined) {
    const seen: { conn: pg.Client | null } = { conn: null };
    const found = (c: pg.Client) => (seen.conn = c);
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...a: unknown[]) {
      const text = textOf(a[0]);
      if (text.includes('pg_try_advisory_lock')) found(this);
      const r = pgQuery.apply(this, a);
      if (this === seen.conn) each(text, r as Promise<unknown>);
      return r as never;
    });
    return seen;
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a network that goes silent: PostgreSQL gives the lock back after a minute, also for the role of the API', async () => {
    const seen = watchLock();
    const r = await h.app.get(PrismaService).withSessionLock('test:keepalive', async () => {
      const c = seen.conn!;
      // read from the socket by PostgreSQL, not from what was asked for
      const { rows } = await c.query<Record<string, string>>(`
        SELECT current_user AS who, current_setting('tcp_keepalives_idle') AS idle,
               current_setting('tcp_keepalives_interval') AS interval, current_setting('tcp_keepalives_count') AS count`);
      const { connection } = c as unknown as {
        connection: { _keepAlive: boolean; _keepAliveInitialDelayMillis: number };
      };
      return { ...rows[0], own: [connection._keepAlive, connection._keepAliveInitialDelayMillis] };
    });
    const api = decodeURIComponent(new URL(process.env.DATABASE_URL!).username);
    expect(r).toEqual({
      locked: true,
      value: { who: api, idle: '30', interval: '10', count: '3', own: [true, 30_000] },
    });
  });

  it('transactions side by side inside one lock: the connection is asked one question at a time', async () => {
    let [open, most, asked] = [0, 0, 0];
    watchLock((text, answer) => {
      if (text !== 'SELECT 1') return;
      asked++;
      most = Math.max(most, ++open);
      const over = () => void open--;
      answer.then(over, over);
    });
    const prisma = h.app.get(PrismaService);
    await prisma.withSessionLock('test:parallel', () =>
      Promise.all(Array.from({ length: 6 }, () => prisma.withTenant(tenantId, (tx) => tx.user.count()))),
    );
    expect([asked, most]).toEqual([6, 1]);
  });

  it('the same organization skipped again and again is said aloud, once it works the count starts anew', async () => {
    const prisma = h.app.get(PrismaService);
    const warn = vi.spyOn(logger, 'warn');
    const said = () => warn.mock.calls.filter(([o]) => (o as { lock?: string }).lock === 'test:skip').length;
    const skip = (n: number) =>
      prisma.withSessionLock('test:skip', async () => {
        for (let i = 0; i < n; i++) await other('test:skip');
      });
    const other = (key: string) => prisma.withSessionLock(key, () => Promise.resolve());
    await skip(2);
    expect(said()).toBe(0);
    await other('test:skip');
    await skip(2);
    expect(said()).toBe(0);
    await skip(4);
    expect(said()).toBe(2);
  });
});
