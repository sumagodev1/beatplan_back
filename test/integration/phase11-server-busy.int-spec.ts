import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { inject } from 'vitest';
import { PermissionCatalogueService } from '../../src/rbac/catalogue.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { describeError } from '../support/error-log.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, seedTestTenant, WEB } from '../support/harness.js';

/**
 * Sign-in under load (Phase 11, found by a 500 at password login in a complete test run): a burst with cold caches does
 * not block the connection pool, a connection that cannot be had is tried again before any work was done, and a database
 * that stays busy answers 503 with Retry-After — never a bare 500. The cause of a server error is in the run's error file.
 */
describeDb('Phase 11 — sign-in when the database is busy', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let sql: pg.Client;

  const login = () =>
    h
      .http()
      .post('/api/v1/auth/password/login')
      .set(WEB)
      .send({ orgCode: A.code, identifier: A.adminEmail, password: DEMO_PASSWORD });
  const cold = () => {
    h.app.get(EntitlementService).invalidateAll();
    h.app.get(PermissionCatalogueService).invalidate();
  };
  /** No connection for the API role while `fn` runs: the open ones are closed, new ones are refused (SQLSTATE 53300). */
  const kill = () =>
    sql.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND usename = $1`,
      [new URL(inject('appUrl')).username],
    );
  const limit = async (n: number) => {
    const { rows } = await sql.query<{ db: string }>('SELECT current_database() AS db');
    await sql.query(`ALTER DATABASE "${rows[0]!.db}" CONNECTION LIMIT ${n}`);
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'BSY');
    sql = new pg.Client({ connectionString: inject('ownerUrl') });
    await sql.connect();
  });
  afterEach(async () => limit(-1));
  afterAll(async () => {
    await sql?.end();
    await h?.close();
  });

  it('40 people sign in at once right after a restart (cold caches): everybody gets in', async () => {
    for (let round = 0; round < 2; round++) {
      cold();
      const res = await Promise.all(Array.from({ length: 40 }, login));
      expect(res.map((r) => r.status)).toEqual(Array.from({ length: 40 }, () => 200));
    }
  }, 60_000);

  it('no free connection: 503 INTERNAL_ERROR SERVER_BUSY with Retry-After, cause in the error file, then normal again', async () => {
    await limit(0);
    await kill();
    const r = await login();
    expect(r.status, JSON.stringify(r.body)).toBe(503);
    expect(r.headers['retry-after']).toBe('2');
    expect(r.body.error).toMatchObject({
      code: 'INTERNAL_ERROR',
      retryable: true,
      details: { reason: 'SERVER_BUSY', retryAfterSeconds: 2 },
    });
    const last = readFileSync(inject('errorLog'), 'utf8').trim().split('\n').at(-1)!;
    expect(JSON.parse(last)).toMatchObject({
      log: 'database busy',
      test: expect.stringContaining('no free connection') as string,
      stack: expect.arrayContaining([expect.stringContaining('at ')]) as string[],
    });
    expect(last).not.toContain(DEMO_PASSWORD);
    expect(last).not.toContain(A.adminEmail);
    await limit(-1);
    await login().expect(200);
  });

  it('the error file holds message, code and stack, never a secret or personal data', () => {
    const e = Object.assign(
      new Error(
        'login of asha@example.com +919812345678 failed: password: "S3cret!" $argon2id$v=19$m=1$abc Bearer abc.def',
      ),
      { code: 'P2010' },
    );
    const line = JSON.stringify(describeError(e));
    expect(line).toContain('P2010');
    expect(line).toContain('failed');
    for (const secret of ['asha@', '9812345678', 'S3cret', 'argon2', 'abc.def']) expect(line).not.toContain(secret);
    const v = Object.assign(new Error('Invalid call({ data: { email: "asha" } })\n\nArgument `x` is missing.'), {
      name: 'PrismaClientValidationError',
    });
    expect(describeError(v).message).toBe('Argument `x` is missing.');
  });

  it('a transaction that cannot start is opened again; one that has begun never runs twice', async () => {
    const prisma = h.app.get(PrismaService);
    await limit(0);
    await kill();
    setTimeout(() => void limit(-1), 120);
    let runs = 0;
    const id = await prisma.withTenant(A.tenantId, async (tx) => {
      runs++;
      return (await tx.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).id;
    });
    expect([id, runs]).toEqual([A.tenantId, 1]);

    runs = 0;
    const lost = prisma.withTenant(A.tenantId, async (tx) => {
      runs++;
      await tx.masterList.create({
        data: { tenantId: A.tenantId, key: `busy_${randomUUID().slice(0, 8)}`, labels: { en: 'x' } },
      });
      await kill();
      await tx.tenant.findMany();
    });
    await expect(lost).rejects.toThrow();
    expect(runs).toBe(1);
    expect(await h.owner.masterList.count({ where: { tenantId: A.tenantId, key: { startsWith: 'busy_' } } })).toBe(0);
  });
});
