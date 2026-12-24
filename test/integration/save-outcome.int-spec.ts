import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject, vi } from 'vitest';
import { AuditService } from '../../src/common/audit/audit.service.js';
import { CommitOutcomeUnknownError } from '../../src/common/prisma-errors.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';

/** "The server is busy, try again" is only said when nothing was saved, and only about the database. */
describeDb('What a 503 says about the saved data', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: Awaited<ReturnType<typeof webLogin>>;
  let categoryCode: string;
  let sql: pg.Client;

  const tasks = () => h.owner.task.count({ where: { tenantId: A.tenantId } });
  const dueAt = new Date(Date.now() + 86_400_000).toISOString();
  const create = () =>
    h
      .http()
      .post(`${api}/admin/tasks`)
      .set(admin.headers)
      .send({ title: 'Outcome', categoryCode, dueAt, assignees: { userIds: [A.userId] } });
  const kill = () =>
    sql.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND usename = $1`,
      [new URL(inject('appUrl')).username],
    );

  /** The answer to the COMMIT of the transaction that sent `marker` is lost; the commit itself goes through. */
  const loseCommit = (marker: RegExp) => {
    const query = pg.Client.prototype.query as unknown as (...a: unknown[]) => unknown;
    const armed = new WeakSet<object>();
    const state = { lost: 0 };
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...a: unknown[]) {
      const text = typeof a[0] === 'string' ? a[0] : ((a[0] as { text?: string } | null)?.text ?? '');
      if (!state.lost && marker.test(text)) armed.add(this);
      const r = query.apply(this, a);
      if (state.lost || !armed.has(this) || text !== 'COMMIT') return r as never;
      state.lost++;
      return Promise.resolve(r).then(() => {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      }) as never;
    });
    return state;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'OUT');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    sql = new pg.Client({ connectionString: inject('ownerUrl') });
    await sql.connect();
    categoryCode = (
      await h.owner.masterValue.findFirstOrThrow({ where: { tenantId: A.tenantId, list: { key: 'task_category' } } })
    ).code;
  }, 120_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await sql?.end();
    await h?.close();
  });

  it('the connection breaks during the work: nothing is saved, 503 SERVER_BUSY, try again', async () => {
    const before = await tasks();
    const audit = h.app.get(AuditService);
    const record = audit.record.bind(audit);
    vi.spyOn(audit, 'record').mockImplementationOnce(async (...a) => {
      await kill();
      return record(...a);
    });
    const r = await create();
    expect([r.status, r.body.error.details.reason, r.body.error.retryable]).toEqual([503, 'SERVER_BUSY', true]);
    expect(await tasks()).toBe(before);
    expect((await create()).status).toBeLessThan(300);
  });

  it('no answer to the COMMIT of a change without a key: RESULT_UNKNOWN, not "try again"', async () => {
    const before = await tasks();
    const s = loseCommit(/INSERT INTO "public"."tasks"/);
    const r = await create();
    expect([s.lost, r.status]).toEqual([1, 503]);
    expect(r.body.error).toMatchObject({
      code: 'INTERNAL_ERROR',
      retryable: false,
      details: { reason: 'RESULT_UNKNOWN' },
    });
    expect(r.headers['retry-after']).toBeUndefined();
    expect(await tasks()).toBe(before + 1);
  });

  it('no answer to the COMMIT of a page that only reads: SERVER_BUSY, try again', async () => {
    const s = loseCommit(/FROM "public"."tasks"/);
    const r = await h.http().get(`${api}/admin/tasks`).set(admin.headers);
    expect([s.lost, r.status, r.body.error?.details?.reason, r.body.error?.retryable]).toEqual([
      1,
      503,
      'SERVER_BUSY',
      true,
    ]);
  });

  it('a first transaction is saved, the second finds no database: RESULT_UNKNOWN', async () => {
    const prisma = h.app.get(PrismaService);
    const orig = prisma.withTenant.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(prisma, 'withTenant').mockImplementation(async (...a: unknown[]) => {
      const r = await orig(...a);
      if (!String(a[1]).includes('this.wf(tx)')) return r;
      // what a handler with two transactions meets
      throw Object.assign(new Error('Timed out fetching a new connection from the pool'), { code: 'P2024' });
    });
    const r = await create();
    expect([r.status, r.body.error.details.reason, r.body.error.retryable]).toEqual([503, 'RESULT_UNKNOWN', false]);
  });

  it('a first transaction is saved, the second meets a deadlock: RESULT_UNKNOWN, not "retry"', async () => {
    const prisma = h.app.get(PrismaService);
    const before = await tasks();
    const orig = prisma.withTenant.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(prisma, 'withTenant').mockImplementation(async (...a: unknown[]) => {
      const r = await orig(...a);
      if (!String(a[1]).includes('this.wf(tx)')) return r;
      throw Object.assign(new Error('Transaction failed due to a write conflict or a deadlock.'), { code: 'P2034' });
    });
    const r = await create();
    expect([r.status, r.body.error.details?.reason, r.body.error.retryable]).toEqual([503, 'RESULT_UNKNOWN', false]);
    expect(await tasks()).toBe(before + 1);
  });

  it('bulk action, no answer to the COMMIT of one item: that item may be done, not "could not be processed"', async () => {
    const prisma = h.app.get(PrismaService);
    const orig = prisma.withTenant.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const fail = (e: Error) =>
      vi
        .spyOn(prisma, 'withTenant')
        .mockImplementation((...a: unknown[]) =>
          String(a[1]).includes('planReassign') ? Promise.reject(e) : orig(...a),
        );
    const act = async () => {
      const items = [{ id: randomUUID(), version: 1 }];
      const r = await h
        .http()
        .post(`${api}/admin/exceptions/bulk-actions`)
        .set(admin.headers)
        .send({ action: 'CANCEL', reason: 'CUSTOMER_REFUSED', items });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data[0] as object;
    };
    fail(new CommitOutcomeUnknownError(new Error('read ECONNRESET')));
    expect(await act()).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR', details: { reason: 'RESULT_UNKNOWN' } },
    });
    fail(new Error('x'));
    expect(await act()).toMatchObject({ ok: false, error: { message: 'This item could not be processed' } });
  });

  it('Redis or the file storage refuses the connection: an unexpected error, not a busy database', async () => {
    const down = Object.assign(new Error(`connect ECONNREFUSED ${randomUUID()}`), { code: 'ECONNREFUSED' });
    vi.spyOn(h.app.get(AuditService), 'record').mockRejectedValueOnce(down);
    const r = await create();
    expect([r.status, r.body.error.code, r.body.error.details]).toEqual([500, 'INTERNAL_ERROR', undefined]);
  });
});
