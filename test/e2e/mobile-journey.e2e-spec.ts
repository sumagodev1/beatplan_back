import { randomUUID } from 'node:crypto';
import { ANDROID, createHarness, describeDb, type Harness, seedTestTenant, syncOp } from '../support/harness.js';

/** The mobile app's real call sequence (beatplan_mobileapp/src/core/api/liveApi.ts) against the real API. */
describeDb('E2E: field employee mobile journey', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('app-config → org code → OTP → device → bootstrap → pull → visit check-in/complete → pull delta → refresh → logout', async () => {
    const T = await seedTestTenant(h, 'E2E');
    const api = '/api/v1';
    const cfg = await h.http().get(`${api}/app-config`).set(ANDROID(1)).expect(200);
    expect(cfg.body.data.minimumSupportedBuild).toBeLessThanOrEqual(1);

    await h.http().post(`${api}/auth/discover`).send({ orgCode: T.code }).expect(200);
    await h.http().post(`${api}/auth/otp/request`).send({ orgCode: T.code, mobile: '9876543210' }).expect(200);
    const tokens = (
      await h
        .http()
        .post(`${api}/auth/otp/verify`)
        .set(ANDROID(1))
        .set('Idempotency-Key', randomUUID())
        .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' })
        .expect(200)
    ).body.data;
    const deviceId = `inst-${randomUUID()}`;
    let headers = {
      ...ANDROID(1),
      'X-Organization-Code': T.code,
      'X-Device-Id': deviceId,
      Authorization: `Bearer ${tokens.accessToken}`,
    };

    const reg = await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set({ ...headers, 'Idempotency-Key': randomUUID() })
      .send({ deviceId, platform: 'android', model: 'Pixel 8' })
      .expect(200);
    expect(reg.body.data).toEqual({ deviceId, status: 'ACTIVE' });

    const boot = await h.http().get(`${api}/mobile/bootstrap`).set(headers).expect(200);
    expect(boot.body.data.tenant.code).toBe(T.code);

    const cursors: Record<string, string> = {};
    for (const ds of ['masters', 'terminology', 'customers', 'visits', 'attendance']) {
      let cursor: string | undefined;
      for (;;) {
        const r = await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query(cursor ? { dataset: ds, cursor } : { dataset: ds })
          .set(headers)
          .expect(200);
        cursor = r.body.data.nextCursor;
        if (!r.body.data.hasMore) break;
      }
      cursors[ds] = cursor!;
    }

    const visitId = T.visitIds[0]!;
    const attendanceId = randomUUID();
    const push = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set({ ...headers, 'Idempotency-Key': randomUUID() })
      .send({
        operations: [
          syncOp({
            entity: 'attendance',
            entityId: attendanceId,
            op: 'CREATE',
            payload: { date: T.today, checkInLat: 19.99, checkInLng: 73.78 },
          }),
          syncOp({
            entity: 'visit',
            entityId: visitId,
            op: 'ACTION',
            action: 'check_in',
            baseVersion: 1,
            payload: { status: 'IN_PROGRESS', checkInLat: 19.99, checkInLng: 73.78 },
          }),
          syncOp({
            entity: 'visit',
            entityId: visitId,
            op: 'ACTION',
            action: 'complete',
            baseVersion: 2,
            payload: { status: 'COMPLETED', outcome: 'ORDER', notes: 'Order for 10 cases' },
          }),
        ],
      })
      .expect(200);
    expect(push.body.data.results.map((r: { status: string }) => r.status)).toEqual([
      'ACCEPTED',
      'ACCEPTED',
      'ACCEPTED',
    ]);

    const delta = await h
      .http()
      .get(`${api}/mobile/sync/pull`)
      .query({ dataset: 'visits', cursor: cursors.visits })
      .set(headers)
      .expect(200);
    expect(delta.body.data.changes).toEqual([
      expect.objectContaining({
        entity: 'visit',
        id: visitId,
        version: 3,
        record: expect.objectContaining({ status: 'COMPLETED', outcome: 'ORDER' }),
      }),
    ]);

    const refreshed = (
      await h.http().post(`${api}/auth/refresh`).send({ refreshToken: tokens.refreshToken }).expect(200)
    ).body.data;
    headers = { ...headers, Authorization: `Bearer ${refreshed.accessToken}` };
    await h.http().get(`${api}/mobile/bootstrap`).set(headers).expect(200);
    await h.http().post(`${api}/auth/logout`).send({ refreshToken: refreshed.refreshToken }).expect(200);
    await h.http().get(`${api}/mobile/bootstrap`).set(headers).expect(401);
  });

  it('password login → device → heartbeat → profile confirmation → me → sessions → logout', async () => {
    const T = await seedTestTenant(h, 'E2EP');
    const api = '/api/v1';
    const d = await h.http().post(`${api}/auth/discover`).send({ orgCode: T.code }).expect(200);
    expect(d.body.data.loginMethods).toContain('PASSWORD');
    const deviceId = `inst-${randomUUID()}`;
    const base = { ...ANDROID(1), 'X-Organization-Code': T.code, 'X-Device-Id': deviceId };
    const tokens = (
      await h
        .http()
        .post(`${api}/auth/password/login`)
        .set(base)
        .send({ orgCode: T.code, identifier: 'EMP-1', password: 'Demo@1234' })
        .expect(200)
    ).body.data;
    const headers = { ...base, Authorization: `Bearer ${tokens.accessToken}` };
    await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set(headers)
      .send({ deviceId, platform: 'android', model: 'Pixel 8', appBuild: 1 })
      .expect(200);
    const hb = await h
      .http()
      .post(`${api}/mobile/devices/heartbeat`)
      .set(headers)
      .send({ appVersion: '1.0.0', appBuild: 1, batteryLevel: 80, locationPermission: 'WHILE_IN_USE' })
      .expect(200);
    expect(hb.body.data).toMatchObject({ status: 'ACTIVE', wipe: false });
    const me1 = await h.http().get(`${api}/auth/me`).set(headers).expect(200);
    expect(me1.body.data.user.profileConfirmedAt).toBeNull();
    expect(me1.body.data.channels).toEqual(['MOBILE']);
    await h.http().patch(`${api}/mobile/profile/confirm`).set(headers).send({ name: 'Field User' }).expect(200);
    const me2 = await h.http().get(`${api}/auth/me`).set(headers).expect(200);
    expect(me2.body.data.user.profileConfirmedAt).toEqual(expect.any(String));
    const sessions = await h.http().get(`${api}/auth/sessions`).set(headers).expect(200);
    expect(sessions.body.data[0]).toMatchObject({ channel: 'MOBILE', deviceId, current: true });
    await h.http().get(`${api}/mobile/bootstrap`).set(headers).expect(200);
    await h.http().post(`${api}/auth/logout`).send({ refreshToken: tokens.refreshToken }).expect(200);
    await h.http().get(`${api}/mobile/bootstrap`).set(headers).expect(401);
  });
});
