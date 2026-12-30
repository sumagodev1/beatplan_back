import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { localParts } from '../../src/tracking/tracking-policy.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Result = { stored: number; dropped: Record<string, number> };

/**
 * P11-C88: the clock of a phone may be a little ahead of the server's. Up to two minutes its times are taken as they are,
 * so an open day has to reach as far; beyond that they are corrected. The clock of the server stands still here.
 */
describeDb('Phase 11 — positions of a phone whose clock is ahead', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let me: Session;
  let mgr: WebSession;
  let now = 0;

  const setGps = async (gps: Prisma.InputJsonObject) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Prisma.InputJsonObject>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...pd, gps: { ...pd.gps, ...gps } }, configVersion: { increment: 1 } },
    });
    // the clock stands still here: two consents of the same moment have no order, and the older one could count
    if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + 1);
    const { consent } = (await h.http().get('/api/v1/mobile/tracking/config').set(me.headers).expect(200)).body.data;
    const { disclosureVersion, policyHash } = consent as { disclosureVersion: string; policyHash: string };
    await h
      .http()
      .post('/api/v1/mobile/tracking/consent')
      .set(me.headers)
      .send({ disclosureVersion, policyHash })
      .expect(200);
  };
  const day = (checkInAgo: number, checkOutAgo: number | null) => {
    const times = {
      checkInAt: new Date(now - checkInAgo * 1000),
      checkOutAt: checkOutAgo === null ? null : new Date(now - checkOutAgo * 1000),
    };
    const where = { tenantId: A.tenantId, userId: A.userId };
    return h.owner.attendanceDay.updateMany({ where, data: times });
  };
  /** One upload of a phone that is `ahead` seconds ahead: positions `ago` seconds old, with the times of the phone. */
  const upload = async (ahead: number, ago: number[], batchId: string = randomUUID()): Promise<Result> => {
    const phone = (sec: number) => new Date(now + ahead * 1000 - sec * 1000).toISOString();
    const samples = ago.map((x) => ({ recordedAt: phone(x), lat: 19.9976, lng: 73.7899, accuracyM: 10 }));
    const r = await h
      .http()
      .post('/api/v1/mobile/tracking/batches')
      .set({ ...me.headers, 'Idempotency-Key': batchId })
      .send({ batchId, deviceTime: phone(0), samples })
      .expect(200);
    return r.body.data as Result;
  };
  const stored = async () =>
    (await h.owner.locationSample.findMany({ where: { userId: A.userId }, orderBy: { recordedAt: 'asc' } })).map(
      (x) => (x.recordedAt.getTime() - now) / 1000,
    );

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P11CLK');
    me = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
    await setGps({ trackingDays: 'ALL_DAYS', trackingStart: '00:00', trackingEnd: '23:59', workWindowOnly: true });
    await h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId: A.userId,
        date: new Date(`${A.today}T00:00:00Z`),
        checkInAt: new Date(),
        source: 'SYNC',
      },
    });
  });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    now = Date.now();
    await h.owner.locationSample.deleteMany({ where: { userId: A.userId } });
    await h.owner.locationLatest.deleteMany({ where: { userId: A.userId } });
    await day(1200, null);
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => h?.close());

  it.each([1, 30, 119, 120])(
    '%i s ahead, open day: the newest positions are stored, with their time',
    async (ahead) => {
      expect(await upload(ahead, [60, 10, 0])).toMatchObject({
        stored: 3,
        dropped: { outsideWorkWindow: 0, future: 0 },
      });
      expect(await stored()).toEqual([ahead - 60, ahead - 10, ahead]);
    },
  );

  it('121 s ahead: corrected as before', async () => {
    expect(await upload(121, [60, 10, 0])).toMatchObject({ stored: 3, dropped: { outsideWorkWindow: 0, future: 0 } });
    expect(await stored()).toEqual([-60, -10, 0]);
  });

  it('a closed day ends at its check-out, also for a phone that is ahead', async () => {
    await day(1200, 5);
    // 40, 10 and 0 s old by a clock 30 s ahead: 10 s before the server's now, 20 s and 30 s after it
    expect(await upload(30, [40, 10, 0])).toMatchObject({ stored: 1, dropped: { outsideWorkWindow: 2, future: 0 } });
    expect(await stored()).toEqual([-10]);
  });

  it('the end of the tracking hours still cuts off', async () => {
    const { hhmm } = localParts(new Date(now), 'Asia/Kolkata');
    // the last minute before midnight has no later minute on the same day
    if (hhmm >= '23:57') return;
    await setGps({ trackingEnd: hhmm });
    try {
      // the position at the server's now lies in the last minute, the one 119 s later behind it
      expect(await upload(119, [119, 0])).toMatchObject({ stored: 1, dropped: { outsideWorkWindow: 1 } });
      expect(await stored()).toEqual([0]);
    } finally {
      await setGps({ trackingEnd: '23:59' });
    }
  });

  it('the same batch twice, and the same positions in another batch: stored once', async () => {
    const id = randomUUID();
    const first = await upload(30, [10, 0], id);
    expect(first.stored).toBe(2);
    expect(await upload(30, [10, 0], id)).toEqual(first);
    expect(await upload(30, [10, 0])).toMatchObject({ stored: 0, dropped: { duplicate: 2 } });
    expect(await stored()).toEqual([20, 30]);
  });

  it('who reads the latest position: live, and the phone is on; an upload after the clock was set right goes on', async () => {
    await upload(119, [0]);
    const live = async () => {
      const r = await h.http().get('/api/v1/admin/tracking/live').set(mgr.headers).expect(200);
      return (r.body.data as { userId: string; status: string; recordedAt: string }[]).find(
        (x) => x.userId === A.userId,
      );
    };
    expect(await live()).toMatchObject({ status: 'LIVE', recordedAt: new Date(now + 119_000).toISOString() });
    // the clock was set right: older times are stored, the newest position stays the latest until its time has passed
    expect((await upload(0, [0])).stored).toBe(1);
    expect(await live()).toMatchObject({ status: 'LIVE', recordedAt: new Date(now + 119_000).toISOString() });
    vi.setSystemTime(now + 120_000);
    now += 120_000;
    expect((await upload(0, [0])).stored).toBe(1);
    expect(await live()).toMatchObject({ status: 'LIVE', recordedAt: new Date(now).toISOString() });
  });
});
