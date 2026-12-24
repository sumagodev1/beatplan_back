import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { vi } from 'vitest';
import { AuditService } from '../../src/common/audit/audit.service.js';
import { AppError } from '../../src/common/errors/app-error.js';
import { idempotencyTimes } from '../../src/common/idempotency/idempotency.interceptor.js';
import { PeriodsService } from '../../src/planning/periods.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { SyncPushService } from '../../src/sync/sync-push.service.js';
import { TenantOnboardingService } from '../../src/tenants/tenant-onboarding.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  syncOp,
  webLogin,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
const busy = () =>
  Object.assign(new Error('Transaction API error: Unable to start a transaction in the given time.'), {
    name: 'PrismaClientKnownRequestError',
    code: 'P2028',
  });

/** One Idempotency-Key saves at most once, whatever fails between the commit of the work and the stored answer. */
describeDb('Idempotency-Key: at most one record per key', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: Awaited<ReturnType<typeof webLogin>>;
  let categoryCode: string;
  let prisma: PrismaService;

  const tasks = () => h.owner.task.count({ where: { tenantId: A.tenantId } });
  const record = (key: string) => h.owner.idempotencyRecord.findFirst({ where: { tenantId: A.tenantId, key } });
  const dueAt = new Date(Date.now() + 86_400_000).toISOString();
  const create = (key: string) =>
    h
      .http()
      .post(`${api}/admin/tasks`)
      .set({ ...admin.headers, 'Idempotency-Key': key })
      .send({ title: 'Once', categoryCode, dueAt, assignees: { userIds: [A.userId] } });

  /** Transactions whose body contains `text` cannot start, `times` times. */
  const failTx = (method: 'withTenant' | 'withPlatform', text: string | string[], times = Infinity) => {
    const orig = prisma[method].bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    let left = times;
    vi.spyOn(prisma, method).mockImplementation((...a: unknown[]) => {
      if (left > 0 && a.some((x) => typeof x === 'function' && [text].flat().some((t) => String(x).includes(t)))) {
        left--;
        return Promise.reject(busy());
      }
      return orig(...a);
    });
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'IDM');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    prisma = h.app.get(PrismaService);
    categoryCode = (
      await h.owner.masterValue.findFirstOrThrow({ where: { tenantId: A.tenantId, list: { key: 'task_category' } } })
    ).code;
  }, 120_000);
  const { renewMs } = idempotencyTimes;
  afterEach(() => {
    vi.restoreAllMocks();
    idempotencyTimes.renewMs = renewMs;
  });
  /** A gate inside the handler: `reached` when the handler is there, `go` lets it go on. */
  const gate = () => {
    let go!: () => void;
    let arrived!: () => void;
    const open = new Promise<void>((r) => (go = r));
    const reached = new Promise<void>((r) => (arrived = r));
    const pass = async () => {
      arrived();
      await open;
    };
    return { go, reached, pass };
  };
  const outcome = (r: { status: number; body: { error?: { retryable: boolean; details?: { reason?: string } } } }) => [
    r.status,
    r.body.error?.details?.reason,
    r.body.error?.retryable,
  ];
  /** No sign of life for `minutes`: the process that had the key is gone. */
  const silentFor = (key: string, minutes: number) =>
    h.owner.idempotencyRecord.updateMany({
      where: { tenantId: A.tenantId, key },
      data: { createdAt: new Date(Date.now() - minutes * 60_000) },
    });
  afterAll(async () => h?.close());

  it('saved, but the answer cannot be stored at once: the client gets its answer and a retry the same one', async () => {
    const [key, before] = [randomUUID(), await tasks()];
    failTx('withTenant', 'COMPLETED', 1);
    const a = await create(key);
    expect(a.status, JSON.stringify(a.body)).toBeLessThan(300);
    await vi.waitFor(async () => expect((await record(key))?.status).toBe('COMPLETED'), 5_000);
    expect(a.headers['idempotent-replayed']).toBeUndefined();
    const b = await create(key).set('Origin', process.env.CORS_ORIGINS!.split(',')[0]!);
    expect(b.body.data).toEqual(a.body.data);
    // the client can say "this was already saved"; a browser may read it
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.headers['access-control-expose-headers']).toContain('Idempotent-Replayed');
    expect(await tasks()).toBe(before + 1);
  });

  it('the answer is never stored (the process died after the commit): the retry is told so, nothing is saved twice', async () => {
    const [key, before] = [randomUUID(), await tasks()];
    failTx('withTenant', 'COMPLETED');
    expect((await create(key)).status).toBeLessThan(300);
    expect((await record(key))?.status).toBe('SAVED');
    // the answer may still come
    expect(outcome(await create(key))).toEqual([409, undefined, true]);
    await silentFor(key, 3);
    for (let i = 0; i < 2; i++) {
      const b = await create(key);
      expect(b.status).toBe(409);
      expect(b.body.error).toMatchObject({
        code: 'CONFLICT',
        retryable: false,
        details: { reason: 'ALREADY_SAVED' },
      });
      expect(b.headers['idempotent-replayed']).toBeUndefined();
    }
    expect(await tasks()).toBe(before + 1);
  });

  it('the commit went through but its answer was lost: 5xx, and the retry does not save again', async () => {
    const [key, before] = [randomUUID(), await tasks()];
    const query = pg.Client.prototype.query as unknown as (...a: unknown[]) => unknown;
    const textOf = (q: unknown) => (typeof q === 'string' ? q : ((q as { text?: string } | null)?.text ?? ''));
    // only the connection that saved the task loses its answer: others commit at the same time
    let [armed, lost] = [null as pg.Client | null, 0];
    const arm = (c: pg.Client) => (armed = c);
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...a: unknown[]) {
      const text = textOf(a[0]);
      if (/INSERT INTO "public"."tasks"/.test(text)) arm(this);
      const r = query.apply(this, a);
      if (armed !== this || text !== 'COMMIT') return r as never;
      armed = null;
      lost++;
      return Promise.resolve(r).then(() => {
        throw new Error('Connection terminated unexpectedly');
      }) as never;
    });
    const a = await create(key);
    vi.restoreAllMocks();
    expect(lost).toBe(1);
    expect(a.status).toBe(503);
    // sending it again is safe, because the request has a key
    expect(a.body.error).toMatchObject({ retryable: true, details: { reason: 'RESULT_UNKNOWN' } });
    expect(await tasks()).toBe(before + 1);
    const b = await create(key);
    expect([b.status, b.body.error?.details?.reason]).toEqual([409, 'ALREADY_SAVED']);
    expect(await tasks()).toBe(before + 1);
  });

  it('the handler failed and saved nothing: the key is free and the retry works', async () => {
    const [key, before] = [randomUUID(), await tasks()];
    vi.spyOn(h.app.get(AuditService), 'record').mockRejectedValueOnce(busy());
    // the row of the key itself is nothing "saved": the same answer as without a key
    expect(outcome(await create(key))).toEqual([503, 'SERVER_BUSY', true]);
    expect(await record(key)).toBeNull();
    expect((await create(key)).status).toBeLessThan(300);
    expect(await tasks()).toBe(before + 1);
  });

  it('a claim whose process died before saving anything is taken over after a while, not before', async () => {
    const [key, before] = [randomUUID(), await tasks()];
    failTx('withTenant', ['this.wf(tx)', 'createdAt: over']);
    expect((await create(key)).status).toBe(503);
    vi.restoreAllMocks();
    const open = await create(key);
    expect([open.status, open.body.error?.retryable]).toEqual([409, true]);
    await h.owner.idempotencyRecord.updateMany({
      where: { tenantId: A.tenantId, key },
      data: { createdAt: new Date(Date.now() - 11 * 60_000) },
    });
    expect((await create(key)).status).toBeLessThan(300);
    expect(await tasks()).toBe(before + 1);
  });

  it('a slow owner whose claim was taken over is rolled back when it comes back', async () => {
    const [key, before] = [randomUUID(), await tasks()];
    const audit = h.app.get(AuditService);
    const write = audit.record.bind(audit) as (...a: unknown[]) => Promise<never>;
    let go!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const waiting = new Promise<void>((r) => (reached = r));
    vi.spyOn(audit, 'record').mockImplementationOnce(async (...a: unknown[]) => {
      reached();
      await gate;
      return write(...a);
    });
    const slow = create(key).then((r) => r);
    await waiting;
    await h.owner.idempotencyRecord.updateMany({
      where: { tenantId: A.tenantId, key },
      data: { createdAt: new Date(Date.now() - 11 * 60_000) },
    });
    const second = await create(key);
    expect(second.status, JSON.stringify(second.body)).toBeLessThan(300);
    go();
    expect((await slow).status).toBe(409);
    expect(await tasks()).toBe(before + 1);
    expect((await create(key)).body.data).toEqual(second.body.data);
  });

  it('taken over, but the second request is refused and saves nothing: the slow first one is saved', async () => {
    const [key, before] = [randomUUID(), await tasks()];
    const audit = h.app.get(AuditService);
    const write = audit.record.bind(audit) as (...a: unknown[]) => Promise<never>;
    const g = gate();
    vi.spyOn(audit, 'record')
      .mockImplementationOnce(async (...a: unknown[]) => {
        await g.pass();
        return write(...a);
      })
      .mockRejectedValueOnce(new AppError('CONFLICT', 'The week is being closed', { reason: 'IN_PROGRESS' }));
    const slow = create(key).then((r) => r);
    await g.reached;
    await silentFor(key, 11);
    expect(outcome(await create(key)).slice(0, 2)).toEqual([409, 'IN_PROGRESS']);
    g.go();
    const first = await slow;
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
    expect(await tasks()).toBe(before + 1);
    expect((await create(key)).body.data).toEqual(first.body.data);
  });

  it('work longer than the time of an abandoned claim (closing a week): the second request waits its turn, one closure', async () => {
    idempotencyTimes.renewMs = 50;
    const key = randomUUID();
    const date = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
    await prisma.withTenant(A.tenantId, (tx) => h.app.get(PeriodsService).ensure(tx, A.tenantId, 'WEEK', date));
    const close = () =>
      h
        .http()
        .post(`${api}/admin/planning/weeks/close`)
        .set({ ...admin.headers, 'Idempotency-Key': key })
        .send({ date });
    const g = gate();
    const audit = h.app.get(AuditService);
    const write = audit.record.bind(audit) as (...a: unknown[]) => Promise<never>;
    let held = false;
    vi.spyOn(audit, 'record').mockImplementation(async (...a: unknown[]) => {
      if (!held && (a[1] as { action?: string }).action === 'planning.week_closed') {
        held = true;
        await g.pass();
      }
      return write(...a);
    });
    const slow = close().then((r) => r);
    await g.reached;
    await new Promise((r) => setTimeout(r, idempotencyTimes.abandonedMs + 500));
    expect(outcome(await close())).toEqual([409, undefined, true]);
    g.go();
    const first = await slow;
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
    expect(await h.owner.weekClosure.count({ where: { tenantId: A.tenantId } })).toBe(1);
    const again = await close();
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.data).toEqual(first.body.data);
  });

  it('the first request is still running after its first commit: "in progress", later its answer', async () => {
    idempotencyTimes.renewMs = 50;
    const sa = await platformLogin(h);
    const [key, body] = [randomUUID(), wizardPayload()];
    const svc = h.app.get(TenantOnboardingService);
    const invite = svc.sendInvitation.bind(svc);
    const g = gate();
    vi.spyOn(svc, 'sendInvitation').mockImplementationOnce(async (...a) => {
      await g.pass();
      return invite(...a);
    });
    const post = () =>
      h
        .http()
        .post(`${api}/platform/tenants`)
        .set({ ...sa.headers, 'Idempotency-Key': key })
        .send(body);
    const first = post().then((r) => r);
    await g.reached;
    expect((await h.owner.platformIdempotencyRecord.findFirst({ where: { key } }))?.status).toBe('SAVED');
    await new Promise((r) => setTimeout(r, idempotencyTimes.runningMs + 200));
    expect(outcome(await post())).toEqual([409, undefined, true]);
    g.go();
    const a = await first;
    expect(a.status).toBe(200);
    expect((await post()).body.data).toEqual(a.body.data);
  });

  it('the handler refuses after it saved something: the key stays, the retry saves nothing again', async () => {
    const [key, before] = [randomUUID(), await tasks()];
    const orig = prisma.withTenant.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    let once = true;
    vi.spyOn(prisma, 'withTenant').mockImplementation(async (...a: unknown[]) => {
      const r = await orig(...a);
      if (!once || !String(a[1]).includes('this.wf(tx)')) return r;
      once = false;
      throw new AppError('CONFLICT', 'A later step refused');
    });
    expect((await create(key)).status).toBe(409);
    expect((await record(key))?.status).toBe('SAVED');
    // the first request is over, so there is nothing to wait for
    expect(outcome(await create(key))).toEqual([409, 'ALREADY_SAVED', false]);
    expect(await tasks()).toBe(before + 1);
  });

  it('a route that recognises repetitions itself (sync push) is run again and gives its own answer', async () => {
    const phone = await login(h, A.code);
    const place = { checkInLat: 19.9976, checkInLng: 73.7899, accuracyM: 12, isMock: false };
    const operation = syncOp({ entity: 'attendance', op: 'CREATE', payload: { date: A.today, ...place } });
    const body = { deviceTime: new Date().toISOString(), operations: [operation] };
    const push = () =>
      h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set({ ...phone.headers, 'Idempotency-Key': `push-${operation.operationId as string}` })
        .send(body);
    // the first run saves the check-in, then fails before it can answer
    const run = SyncPushService.prototype.push as (...a: unknown[]) => Promise<never>;
    vi.spyOn(SyncPushService.prototype, 'push').mockImplementationOnce(async function (this: unknown, ...a: unknown[]) {
      await run.apply(this, a);
      throw busy();
    });
    expect((await push()).status).toBe(503);
    const saved = () => h.owner.attendanceDay.count({ where: { tenantId: A.tenantId } });
    expect(await saved()).toBe(1);
    const again = await push();
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.data.results[0].status).toBe('DUPLICATE_ALREADY_PROCESSED');
    expect(await saved()).toBe(1);
  });

  it('the same key with other content, or on another route: refused with a reason of its own, nothing is saved', async () => {
    const key = randomUUID();
    await create(key).expect(200);
    const before = await tasks();
    const post = (path: string, body: object) =>
      h
        .http()
        .post(`${api}${path}`)
        .set({ ...admin.headers, 'Idempotency-Key': key })
        .send(body);
    const other = { title: 'Another', categoryCode, dueAt, assignees: { userIds: [A.userId] } };
    for (const r of [await post('/admin/tasks', other), await post('/admin/issues', { title: 'Once' })]) {
      expect(outcome(r)).toEqual([409, 'IDEMPOTENCY_KEY_REUSED', false]);
      expect(r.body.error.code).toBe('CONFLICT');
    }
    expect(await tasks()).toBe(before);
    expect((await create(key).expect(200)).headers['idempotent-replayed']).toBe('true');
  });

  it('OpenAPI: every idempotent route documents the header, no other one does', async () => {
    const { buildOpenApiDocument } = await import('../../src/openapi/document.js');
    const paths = buildOpenApiDocument(h.app).paths as Record<string, Record<string, { responses: object }>>;
    const has = (path: string, method: string) =>
      JSON.stringify(paths[path]![method]!.responses).includes('Idempotent-Replayed');
    expect(has(`${api}/admin/tasks`, 'post')).toBe(true);
    expect(has(`${api}/mobile/sync/push`, 'post')).toBe(true);
    expect(has(`${api}/admin/tasks`, 'get')).toBe(false);
    expect(JSON.stringify(paths)).not.toContain('x-idempotent');
  });

  it('platform: one payment, although its answer could not be stored', async () => {
    const sa = await platformLogin(h);
    const org = await h.http().post(`${api}/platform/tenants`).set(sa.headers).send(wizardPayload()).expect(200);
    const id = org.body.data.tenant.id as string;
    const key = randomUUID();
    const pay = () =>
      h
        .http()
        .post(`${api}/platform/tenants/${id}/payments`)
        .set({ ...sa.headers, 'Idempotency-Key': key })
        .send({ paidOn: '2026-12-01', method: 'UPI', reason: 'Payment', amount: '1' });
    const table = prisma.client.platformIdempotencyRecord;
    failTx('withPlatform', 'COMPLETED');
    vi.spyOn(table, 'update').mockRejectedValue(busy()); // where the answer was stored before
    const a = await pay();
    expect(outcome(await pay())).toEqual([409, undefined, true]);
    await h.owner.platformIdempotencyRecord.updateMany({
      where: { key },
      data: { createdAt: new Date(Date.now() - 3 * 60_000) },
    });
    const b = await pay();
    expect(await h.owner.subscriptionPayment.count({ where: { tenantId: id } })).toBe(1);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect([b.status, b.body.error?.details?.reason]).toEqual([409, 'ALREADY_SAVED']);
  });
});
