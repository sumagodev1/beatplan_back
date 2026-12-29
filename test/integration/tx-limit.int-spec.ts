import pg from 'pg';
import { inject } from 'vitest';
import { isDatabaseBusy, isOverTime, isStatementTimeout } from '../../src/common/prisma-errors.js';
import { TenantStepsJob } from '../../src/jobs/tenant-steps.job.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, seedTestTenant, WEB } from '../support/harness.js';

/**
 * The time limit of a transaction also ends the statement that is running. Without it a statement went on for as long
 * as it liked (limit 1 s, statement 6 s, end after 6.3 s), and its transaction held back the pull of every phone.
 */
describeDb('Time limit of transactions', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let prisma: PrismaService;
  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'TXL');
    prisma = h.app.get(PrismaService);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => h?.close());

  const failure = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  /** Every transaction of the server gets this limit, as if its own were as short. */
  const everyLimit = (timeoutMs: number) => {
    const original = prisma.withTenant.bind(prisma);
    vi.spyOn(prisma, 'withTenant').mockImplementation((tenantId, fn, o) => original(tenantId, fn, { ...o, timeoutMs }));
  };

  it('ends a statement that is still running, and the transaction with it', async () => {
    const t0 = Date.now();
    let xid = '';
    const e = await failure(
      prisma.withTenant(
        A.tenantId,
        async (tx) => {
          xid = (await tx.$queryRaw<{ x: string }[]>`SELECT pg_current_xact_id()::text AS x`)[0]!.x;
          await tx.$queryRaw`SELECT pg_sleep(8)::text`;
        },
        { timeoutMs: 700 },
      ),
    );
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect([isDatabaseBusy(e), isOverTime(e)], String(e)).toEqual([true, true]);
    const [r] = await h.owner.$queryRaw<{ s: string }[]>`SELECT pg_xact_status(${xid}::xid8) AS s`;
    expect(r!.s).toBe('aborted');
  });

  it('platform transactions have theirs, and a statement ends with it', async () => {
    const show = (tx: Tx) => tx.$queryRaw<{ v: string }[]>`SELECT current_setting('statement_timeout') AS v`;
    expect(await prisma.withPlatform(show)).toEqual([{ v: '15s' }]);
    expect(await prisma.withPlatform(show, { timeoutMs: 60_000 })).toEqual([{ v: '1min' }]);
    expect(await prisma.client.$transaction(show)).toEqual([{ v: '5s' }]);
    expect(await prisma.client.$transaction(show, { timeout: 20_000 })).toEqual([{ v: '20s' }]);
    const sleep = (tx: Tx) => tx.$queryRaw`SELECT pg_sleep(8)::text`;
    const t0 = Date.now();
    for (const p of [
      prisma.withPlatform(sleep, { timeoutMs: 500 }),
      prisma.client.$transaction(sleep, { timeout: 500 }),
    ]) {
      const e = await failure(p);
      expect(isOverTime(e), String(e)).toBe(true);
    }
    expect(Date.now() - t0).toBeLessThan(6_000);
  });

  it('each transaction has its own limit; a shorter one of the caller wins; nothing stays on the connection', async () => {
    const limitIn = (o?: { timeoutMs: number }) =>
      prisma.withTenant(
        A.tenantId,
        (tx) => tx.$queryRaw<{ v: string }[]>`SELECT current_setting('statement_timeout') AS v`,
        o,
      );
    expect(await limitIn()).toEqual([{ v: '15s' }]);
    expect(await limitIn({ timeoutMs: 120_000 })).toEqual([{ v: '2min' }]);
    const t0 = Date.now();
    const e = await failure(
      prisma.withTenant(A.tenantId, async (tx) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', '200', true)`;
        await tx.$queryRaw`SELECT pg_sleep(8)::text`;
      }),
    );
    expect(isStatementTimeout(e), String(e)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5_000);
    const outside = await prisma.client.$queryRaw<{ v: string }[]>`SELECT current_setting('statement_timeout') AS v`;
    expect(outside).toEqual([{ v: '0' }]);
  });

  it('a request ended that way is answered like a busy database: 503, try again', async () => {
    const other = new pg.Client({ connectionString: inject('ownerUrl') });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM users WHERE tenant_id = $1 FOR UPDATE', [A.tenantId]);
      everyLimit(700);
      const login = () =>
        h
          .http()
          .post('/api/v1/auth/password/login')
          .set(WEB)
          .send({ orgCode: A.code, identifier: A.adminEmail, password: DEMO_PASSWORD });
      const r = await login();
      expect(r.status, JSON.stringify(r.body)).toBe(503);
      expect(r.headers['retry-after']).toBe('2');
      expect(r.body.error).toMatchObject({ retryable: true, details: { reason: 'SERVER_BUSY' } });
      await other.query('ROLLBACK');
      vi.restoreAllMocks();
      await login().expect(200);
    } finally {
      await other.end();
    }
  });

  it('a job step ended that way counts as failed, and the steps behind it run', async () => {
    class TestJob extends TenantStepsJob {
      readonly key = 'test.limit';
      readonly description = 'test';
      readonly runAt = '00:00';
    }
    const job = new TestJob(prisma, h.app.get(EntitlementService));
    job.addStep({
      key: 'slow',
      order: 1,
      run: async (tx) => {
        await tx.$queryRaw`SELECT pg_sleep(8)::text`;
        return { slow: 1 };
      },
    });
    job.addStep({ key: 'next', order: 2, run: () => Promise.resolve({ next: 1 }) });
    everyLimit(700);
    expect(await job.runTenant(A.tenantId)).toEqual({ stepsFailed: 1, next: 1 });
  });
});
