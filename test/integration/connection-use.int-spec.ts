import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { txGuardViolations } from '../../src/prisma/tx-scope.js';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  syncOp,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';
const PEOPLE = 40;
const all = (status: number) => ({ [status]: PEOPLE });
const tally = (xs: (number | string)[]) =>
  xs.reduce<Record<string, number>>((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {});

/**
 * Many people at the moment the shared caches run out. Each request holds one connection; before, the loaders of the
 * caches took a second one inside the open transaction, and with every connection held that way the server stood still
 * until the time limit (503 for everybody, also for requests that had nothing to do with it).
 */
describeDb('Bursts with expired caches do not block the connection pool', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  const phones: { headers: Record<string, string>; deviceId: string }[] = [];
  let ahead = 0;
  const realNow = Date.now.bind(Date);

  /** The in-memory caches have run out (the longest lives 5 minutes, the others 30 s); nothing was cleared. */
  const expire = (ms = 6 * 60_000) => {
    ahead += ms;
  };

  beforeAll(async () => {
    process.env.DB_POOL_MAX = '10';
    h = await createHarness();
    delete process.env.DB_POOL_MAX;
    A = await seedTestTenant(h, 'CON');
    const base = await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543210' } });
    const cred = await h.owner.userCredential.findFirstOrThrow({ where: { userId: base.id } });
    const roles = await h.owner.userRole.findMany({ where: { userId: base.id } });
    for (let i = 0; i < PEOPLE; i++) {
      const id = randomUUID();
      const mobile = `97000000${String(i).padStart(2, '0')}`;
      const own = { id, mobile, email: `p${i}@con.test`, employeeCode: `CON${i}` };
      await h.owner.user.create({ data: { ...(base as object), ...own } as never });
      const c: Record<string, unknown> = { ...cred, userId: id };
      if ('id' in c) c.id = randomUUID();
      await h.owner.userCredential.create({ data: c as never });
      for (const r of roles) {
        const link: Record<string, unknown> = { ...r, userId: id };
        if ('id' in link) link.id = randomUUID();
        await h.owner.userRole.create({ data: link as never });
      }
      const deviceId = `d-${randomUUID()}`;
      const login = await h
        .http()
        .post(`${api}/auth/password/login`)
        .set(ANDROID())
        .send({ orgCode: A.code, identifier: mobile, password: DEMO_PASSWORD })
        .expect(200);
      const token = login.body.data.accessToken as string;
      phones.push({ deviceId, headers: { ...ANDROID(), Authorization: `Bearer ${token}`, 'X-Device-Id': deviceId } });
    }
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });

  it('40 phones register their device at once', async () => {
    expire();
    const r = await Promise.all(
      phones.map((p) =>
        h
          .http()
          .post(`${api}/mobile/devices/register`)
          .set(p.headers)
          .send({ deviceId: p.deviceId, platform: 'android', model: 'T' }),
      ),
    );
    expect(tally(r.map((x) => (x.status < 300 ? 200 : x.status)))).toEqual(all(200));
  }, 60_000);

  const push = (op: () => ReturnType<typeof syncOp>) =>
    Promise.all(
      phones.map((p) =>
        h
          .http()
          .post(`${api}/mobile/sync/push`)
          .set(p.headers)
          .send({ deviceTime: new Date().toISOString(), operations: [op()] }),
      ),
    );

  it('40 phones check in through sync at once', async () => {
    expire();
    const place = { checkInLat: 19.9976, checkInLng: 73.7899, accuracyM: 12, isMock: false };
    const r = await push(() => syncOp({ entity: 'attendance', op: 'CREATE', payload: { date: A.today, ...place } }));
    expect(tally(r.map((x) => x.status))).toEqual(all(200));
    const saved = await h.owner.attendanceDay.count({ where: { tenantId: A.tenantId } });
    expect(saved, JSON.stringify(r[0]!.body)).toBe(PEOPLE);
  }, 60_000);

  it('40 phones send an expense claim at once', async () => {
    expire(31_000);
    const r = await push(() =>
      syncOp({ entity: 'expense_claim', op: 'CREATE', payload: { title: 'Travel', items: [] } }),
    );
    expect(tally(r.map((x) => x.status))).toEqual(all(200));
  }, 60_000);

  it('40 × open a tree node, and somebody else is not kept waiting', async () => {
    const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    expire();
    const nodes = Promise.all(
      Array.from({ length: PEOPLE }, () =>
        h.http().get(`${api}/admin/hierarchy/nodes/${A.nodeIds.ORG_REPORTING!.root}`).set(admin.headers),
      ),
    );
    const me = await h.http().get(`${api}/auth/me`).set(admin.headers);
    expect(me.status).toBe(200);
    expect(tally((await nodes).map((x) => x.status))).toEqual(all(200));
  }, 60_000);

  it('the guard is on in this suite: a second connection inside a transaction is refused', async () => {
    const prisma = h.app.get(PrismaService);
    const inside = (fn: () => unknown) =>
      prisma.withTenant(A.tenantId, async () => {
        await fn();
      });
    const before = prisma.client;
    for (const fn of [
      () => prisma.client.tenant.count(),
      () => before.tenant.count(),
      () => before.$transaction(async (tx) => tx.tenant.count()),
      () => prisma.withTenant(A.tenantId, (tx) => tx.user.count()),
      () => prisma.withPlatform((tx) => tx.tenant.count()),
      () => prisma.withSessionLock('x', () => Promise.resolve(1)),
    ])
      await expect(inside(fn)).rejects.toThrow('second database connection inside an open transaction');
    await expect(prisma.withPlatform(() => prisma.client.tenant.count())).rejects.toThrow('second database connection');
    expect(txGuardViolations.splice(0)).toHaveLength(7); // a refusal somebody caught would fail the suite at its end
    // the ways that stay on the same connection
    await expect(
      prisma.withTenant(A.tenantId, async (tx) => [
        await prisma.db.tenant.count({ where: { id: A.tenantId } }),
        (await prisma.readTenant(A.tenantId, (t) => Promise.resolve(t))) === tx,
      ]),
    ).resolves.toEqual([1, true]);
  });
});
