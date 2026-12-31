import { randomUUID } from 'node:crypto';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  type WebSession,
  webLogin,
} from '../support/harness.js';

/** Rows of the same organization that none of these searches is about */
const OTHERS = 20_000;

/**
 * Three searches that read every row of the organization, because below row-level security an index serves no condition
 * with upper / btrim / ->> or an enum. Counted as the API role, which the server and its jobs both use; with statistics
 * and without (right after a large import).
 */
describeDb('Phase 11 — searches below row-level security use their index', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;
  let mgrId = '';

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'IDX');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    await h.owner.$executeRaw`
      INSERT INTO customers (id, tenant_id, code, name, updated_at)
      SELECT gen_random_uuid(), ${A.tenantId}::uuid, 'Shop-' || g, 'Shop ' || g, now() FROM generate_series(1, ${OTHERS}) g`;
    await h.owner.$executeRaw`
      INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload, status)
      SELECT gen_random_uuid(), ${A.tenantId}::uuid, 'x', g::text, 'planning.notification', '{}', 'PUBLISHED'
        FROM generate_series(1, ${OTHERS}) g`;
  }, 120_000);
  afterAll(async () => h?.close());

  const readSoFar = async (table: string): Promise<number> => {
    // a connection hands in its counts with the first transaction that ends a second after the last time
    await new Promise((done) => setTimeout(done, 1_100));
    const prisma = h.app.get(PrismaService);
    await Promise.all(
      Array.from({ length: 20 }, () => prisma.withTenant(A.tenantId, (tx) => tx.$executeRaw`SELECT pg_sleep(0.1)`)),
    );
    const [r] = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT (t.seq_tup_read + (SELECT sum(i.idx_tup_read) FROM pg_stat_user_indexes i WHERE i.relid = t.relid))::float8 AS n
        FROM pg_stat_user_tables t WHERE t.relname = ${table}`;
    return r!.n;
  };
  /** Runs `ask` with the statistics of the table and without them; each time it may read only a few rows. */
  const readsFew = async (table: string, ask: () => Promise<void>) => {
    try {
      for (const how of ['with', 'without']) {
        if (how === 'with') await h.owner.$executeRawUnsafe(`ANALYZE ${table}`);
        else {
          await h.owner.$executeRaw`DELETE FROM pg_statistic WHERE starelid = ${table}::regclass`;
          await h.owner.$executeRaw`UPDATE pg_class SET reltuples = -1, relpages = 0 WHERE oid = ${table}::regclass`;
        }
        const before = await readSoFar(table);
        await ask();
        const n = (await readSoFar(table)) - before;
        process.stdout.write(`[reads] ${table} ${how} statistics: ${n}\n`);
        expect(n, `${table}, ${how} statistics: rows read`).toBeLessThan(OTHERS / 10);
      }
    } finally {
      await h.owner.$executeRawUnsafe(`ANALYZE ${table}`);
    }
  };
  const post = (path: string, body: object) =>
    h
      .http()
      .post(`/api/v1/admin${path}`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send(body);

  it('a customer with the same code, whatever its case and outer spaces', async () => {
    await readsFew('customers', async () => {
      const r = (await post('/customers/duplicates/check', { name: 'New shop', code: ' sHOP-77 ' }).expect(200)).body;
      expect(r.data.candidates.map((c: { code: string }) => c.code)).toEqual(['Shop-77']);
    });
  }, 60_000);

  it('the column says what the unique index says, for every writer; other kinds of spaces stay as they are', async () => {
    const codes = ['  ab-1 ', 'Ab\u00a02', '\u00a0ab-3', '\tab-4', 'ß-5', 'é 6', 'दुकान-7', 'i-8', ''];
    await h.owner.customer.createMany({
      data: codes.map((code, i) => ({ id: randomUUID(), tenantId: A.tenantId, code, name: `Odd ${i}` })),
    });
    const [r] = await h.owner.$queryRaw<{ n: number; same: boolean }[]>`
      SELECT count(*)::int AS n, bool_and(code_norm IS NOT DISTINCT FROM upper(btrim(code))) AS same FROM customers
       WHERE tenant_id = ${A.tenantId}::uuid`;
    expect(r!.n).toBeGreaterThan(OTHERS);
    expect(r!.same).toBe(true);
    // a changed code changes the column with it
    const one = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'Shop-1' } });
    await h.owner.customer.update({ where: { id: one.id }, data: { code: ' other-1 ' } });
    const [c] = await h.owner.$queryRaw<{ code_norm: string }[]>`
      SELECT code_norm FROM customers WHERE id = ${one.id}::uuid`;
    expect(c!.code_norm).toBe('OTHER-1');
    // still one code per organization, whatever its case
    const again = { id: randomUUID(), tenantId: A.tenantId, code: 'SHOP-2 ', name: 'Again' };
    await expect(h.owner.customer.create({ data: again })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('the events that wait to be sent', async () => {
    const dispatcher = h.app.get(OutboxDispatcher);
    await dispatcher.drain(new Date(), { tenantId: A.tenantId });
    await readsFew('outbox_events', async () => {
      const waiting = await h.owner.outboxEvent.create({
        data: {
          tenantId: A.tenantId,
          aggregateType: 'x',
          aggregateId: 'waiting',
          eventType: 'planning.notification',
          payload: { template: 'none', recipients: [] },
        },
      });
      await dispatcher.drain(new Date(Date.now() + 1_000), { tenantId: A.tenantId });
      expect((await h.owner.outboxEvent.findUniqueOrThrow({ where: { id: waiting.id } })).status).not.toBe('PENDING');
    });
  }, 60_000);

  it('the tasks that were taken away from somebody, when the phone asks for changes', async () => {
    const task = async (title: string, userId = A.userId) => {
      const body = { title, categoryCode: 'MERCHANDISING', dueAt: new Date(Date.now() + 2 * 86_400_000).toISOString() };
      const made = await post('/tasks', { ...body, assignees: { userIds: [userId] } }).expect(200);
      return made.body.data.tasks[0] as { id: string; version: number };
    };
    const [taken, kept, theirs] = [await task('Taken'), await task('Kept'), await task('Theirs', mgrId)];
    // tasks that other people lost
    await h.owner.$executeRaw`
      INSERT INTO task_history (id, tenant_id, task_id, kind, data)
      SELECT gen_random_uuid(), ${A.tenantId}::uuid, ${theirs.id}::uuid, 'REASSIGNED',
             jsonb_build_object('fromUserId', gen_random_uuid()) FROM generate_series(1, ${OTHERS})`;
    await post(`/tasks/${taken.id}/reassign`, { version: taken.version, userId: mgrId, reason: 'Leave' }).expect(200);
    await readsFew('task_history', async () => {
      const r = await h.http().get('/api/v1/mobile/sync/pull?dataset=tasks').set(field.headers).expect(200);
      const seen = r.body.data.changes as { id: string; deleted: boolean }[];
      expect(seen.find((x) => x.id === taken.id)).toMatchObject({ deleted: true });
      expect(seen.find((x) => x.id === kept.id)).toMatchObject({ deleted: false });
    });
  }, 60_000);
});
