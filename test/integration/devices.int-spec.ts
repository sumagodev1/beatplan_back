import { randomUUID } from 'node:crypto';
import {
  ANDROID,
  createHarness,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';

describeDb('Devices: binding policy, heartbeat, profile, admin revoke + wipe, sessions, login history', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;

  beforeAll(async () => {
    h = await createHarness();
    T = await seedTestTenant(h, 'DEV', { security: { maxDevicesPerUser: 1 } });
  });
  afterAll(async () => h.close());

  it('binding policy: second device → DEVICE_LIMIT_REACHED; same device re-registers idempotently; new-device event', async () => {
    const s1 = await login(h, T.code);
    await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set(s1.headers)
      .send({ deviceId: s1.deviceId, platform: 'android', model: 'Again' })
      .expect(200);
    const s2 = await login(h, T.code, '9876543210', false);
    const r = await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set(s2.headers)
      .send({ deviceId: s2.deviceId, platform: 'android' })
      .expect(403);
    expect(r.body.error).toMatchObject({ code: 'DEVICE_LIMIT_REACHED', details: { maxDevices: 1 } });
    // the same installation logging in again is fine
    const again = await login(h, T.code, '9876543210', false);
    await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set({ ...again.headers, 'X-Device-Id': s1.deviceId })
      .send({ deviceId: s1.deviceId, platform: 'android' })
      .expect(200);
    expect(
      await h.owner.outboxEvent.count({ where: { tenantId: T.tenantId, eventType: 'security.new_device_login' } }),
    ).toBe(1);
  });

  it('heartbeat + one-time profile confirmation', async () => {
    const s = await login(h, T.code, '9876543211'); // manager (mobile + web)
    const hb = await h
      .http()
      .post(`${api}/mobile/devices/heartbeat`)
      .set(s.headers)
      .send({ appVersion: '1.0.0', appBuild: 1, osVersion: '15', batteryLevel: 54, locationPermission: 'ALWAYS' })
      .expect(200);
    expect(hb.body.data).toMatchObject({
      status: 'ACTIVE',
      wipe: false,
      configurationVersion: expect.any(Number),
      tenantConfigVersion: expect.any(Number),
    });
    expect(new Date(hb.body.data.serverTime).getTime()).toBeGreaterThan(0);
    const d = await h.owner.device.findFirst({ where: { deviceKey: s.deviceId } });
    expect(d).toMatchObject({ batteryLevel: 54, locationPermission: 'ALWAYS', osVersion: '15' });
    await h
      .http()
      .post(`${api}/mobile/devices/heartbeat`)
      .set(s.headers)
      .send({ appVersion: '1.0.0', appBuild: 1, batteryLevel: 101 })
      .expect(400);

    const c = await h
      .http()
      .patch(`${api}/mobile/profile/confirm`)
      .set(s.headers)
      .send({ name: 'Sneha K.', email: 'Sneha@Example.test' })
      .expect(200);
    const at = c.body.data.profileConfirmedAt as string;
    const me = await h.http().get(`${api}/auth/me`).set(s.headers).expect(200);
    expect(me.body.data.user).toMatchObject({ name: 'Sneha K.', email: 'sneha@example.test', profileConfirmedAt: at });
    const second = await h.http().patch(`${api}/mobile/profile/confirm`).set(s.headers).send({}).expect(200);
    expect(second.body.data.profileConfirmedAt).toBe(at);
  });

  it('only ORG_ADMIN reaches /admin/*', async () => {
    const mgr = await webLogin(h, T.code, '9876543211');
    const r = await h.http().get(`${api}/admin/devices`).set(mgr.headers).expect(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
    const F = await seedTestTenant(h, 'FLD');
    const field = await login(h, F.code);
    const denied = await h.http().get(`${api}/admin/devices`).set(field.headers).expect(403);
    expect(denied.body.error.code).toBe('FORBIDDEN'); // field employee is not an ORG_ADMIN
  });

  it('admin revoke + wipe: sessions die immediately, every call from the device → DEVICE_REVOKED wipe:true; audited with reason', async () => {
    const R = await seedTestTenant(h, 'RVK', { security: { maxDevicesPerUser: 1 } });
    const s = await login(h, R.code);
    const admin = await webLogin(h, R.code, R.adminEmail);
    const list = await h.http().get(`${api}/admin/devices?status=ACTIVE&pageSize=10`).set(admin.headers).expect(200);
    expect(list.body.pagination).toMatchObject({ page: 1, pageSize: 10, total: 1, hasMore: false });
    const device = list.body.data[0];
    expect(device).toMatchObject({
      user: { id: R.userId, employeeCode: 'EMP-1' },
      platform: 'android',
      status: 'ACTIVE',
      revokedAt: null,
    });

    const noReason = await h
      .http()
      .post(`${api}/admin/devices/${device.id}/revoke`)
      .set(admin.headers)
      .send({ wipe: true })
      .expect(400);
    expect(noReason.body.error.code).toBe('VALIDATION_FAILED');
    const revoked = await h
      .http()
      .post(`${api}/admin/devices/${device.id}/revoke`)
      .set({ ...admin.headers, 'User-Agent': 'AdminWeb/1.0' })
      .send({ reason: 'Phone lost', wipe: true })
      .expect(200);
    expect(revoked.body.data).toMatchObject({ status: 'REVOKED', revokeReason: 'Phone lost' });

    await h.http().post(`${api}/auth/otp/request`).set(ANDROID()).send({ orgCode: R.code, mobile: '9876543210' });
    for (const call of [
      h.http().get(`${api}/mobile/bootstrap`).set(s.headers),
      h.http().get(`${api}/auth/me`).set(s.headers),
      h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }),
      h
        .http()
        .post(`${api}/auth/otp/verify`)
        .set({ ...ANDROID(), 'X-Device-Id': s.deviceId })
        .send({ orgCode: R.code, mobile: '9876543210', otp: '123456' }),
    ]) {
      const r = await call;
      expect(r.status).toBe(403);
      expect(r.body.error).toMatchObject({ code: 'DEVICE_REVOKED', details: { wipe: true } });
    }
    expect(await h.owner.session.count({ where: { tenantId: R.tenantId, userId: R.userId, revokedAt: null } })).toBe(0);
    const audit = await h.owner.auditLog.findFirst({ where: { tenantId: R.tenantId, action: 'device.revoked' } });
    expect(audit).toMatchObject({ reason: 'Phone lost', channel: 'WEB', actorUserId: R.adminId });
    expect(audit!.ip).toBeTruthy();
    expect(audit!.userAgent).toBe('AdminWeb/1.0');

    // after the admin revoked the old one, a new device can be registered (limit counts ACTIVE devices)
    await login(h, R.code);
  });

  it('admin reactivate: a revoked device may sign in again; wipe order cleared; limit respected; audited', async () => {
    const X = await seedTestTenant(h, 'REA', { security: { maxDevicesPerUser: 1 } });
    const s = await login(h, X.code);
    const admin = await webLogin(h, X.code, X.adminEmail);
    const [device] = (await h.http().get(`${api}/admin/devices`).set(admin.headers).expect(200)).body.data;
    const notRevoked = await h
      .http()
      .post(`${api}/admin/devices/${device.id}/reactivate`)
      .set(admin.headers)
      .send({ reason: 'x' })
      .expect(409);
    expect(notRevoked.body.error.code).toBe('INVALID_TRANSITION');
    await h
      .http()
      .post(`${api}/admin/devices/${device.id}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Phone lost', wipe: true })
      .expect(200);
    await h.http().post(`${api}/admin/devices/${device.id}/reactivate`).set(admin.headers).send({}).expect(400);

    // while revoked, a second phone took the only slot → reactivating the old one would exceed the limit
    await login(h, X.code);
    const full = await h
      .http()
      .post(`${api}/admin/devices/${device.id}/reactivate`)
      .set(admin.headers)
      .send({ reason: 'Found it' })
      .expect(403);
    expect(full.body.error).toMatchObject({ code: 'DEVICE_LIMIT_REACHED', details: { maxDevices: 1 } });
    const [second] = (await h.http().get(`${api}/admin/devices?status=ACTIVE`).set(admin.headers).expect(200)).body
      .data;
    expect(second.id).not.toBe(device.id);
    await h
      .http()
      .post(`${api}/admin/devices/${second.id}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Temporary phone returned', wipe: false })
      .expect(200);

    const ok = await h
      .http()
      .post(`${api}/admin/devices/${device.id}/reactivate`)
      .set(admin.headers)
      .send({ reason: 'Phone found' })
      .expect(200);
    expect(ok.body.data).toMatchObject({ status: 'ACTIVE', revokedAt: null, revokeReason: null, wipeRequested: false });
    // old sessions stay dead; signing in again from the same installation works and the wipe order is gone.
    // Contract C10 (2026-12-14): once the device is ACTIVE again the old session answers 401 SESSION_REVOKED
    // (was 403 DEVICE_REVOKED, which made the app wipe an active device).
    const old = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(401);
    expect(old.body.error).toMatchObject({ code: 'UNAUTHENTICATED', details: { reason: 'SESSION_REVOKED' } });
    await h.http().post(`${api}/auth/otp/request`).set(ANDROID()).send({ orgCode: X.code, mobile: '9876543210' });
    const v = await h
      .http()
      .post(`${api}/auth/otp/verify`)
      .set({ ...ANDROID(), 'X-Device-Id': s.deviceId })
      .send({ orgCode: X.code, mobile: '9876543210', otp: '123456' })
      .expect(200);
    const hb = await h
      .http()
      .post(`${api}/mobile/devices/heartbeat`)
      .set({ ...ANDROID(), Authorization: `Bearer ${v.body.data.accessToken}`, 'X-Device-Id': s.deviceId })
      .send({ appVersion: '1.0.0', appBuild: 1 })
      .expect(200);
    expect(hb.body.data).toMatchObject({ status: 'ACTIVE', wipe: false });
    const audit = await h.owner.auditLog.findFirst({ where: { tenantId: X.tenantId, action: 'device.reactivated' } });
    expect(audit).toMatchObject({ reason: 'Phone found', actorUserId: X.adminId, channel: 'WEB' });
  });

  it('admin login history (paged) and sessions list / revoke', async () => {
    const S = await seedTestTenant(h, 'ADMS');
    const field = await login(h, S.code);
    await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(ANDROID())
      .send({ orgCode: S.code, identifier: '9876543210', password: 'nope' })
      .expect(401);
    const admin = await webLogin(h, S.code, S.adminEmail);
    const hist = await h
      .http()
      .get(`${api}/admin/users/${S.userId}/login-history?pageSize=1`)
      .set(admin.headers)
      .expect(200);
    expect(hist.body.pagination).toMatchObject({ page: 1, pageSize: 1, total: 2, hasMore: true, nextCursor: '2' });
    expect(hist.body.data[0]).toMatchObject({ success: false, method: 'PASSWORD', failureReason: 'WRONG_PASSWORD' });
    await h.http().get(`${api}/admin/users/${randomUUID()}/login-history`).set(admin.headers).expect(404);

    const sessions = await h.http().get(`${api}/admin/sessions?userId=${S.userId}`).set(admin.headers).expect(200);
    expect(sessions.body.data).toHaveLength(1);
    expect(sessions.body.data[0]).toMatchObject({ userId: S.userId, channel: 'MOBILE', deviceId: field.deviceId });
    const sid = sessions.body.data[0].id as string;
    await h.http().post(`${api}/admin/sessions/${sid}/revoke`).set(admin.headers).send({}).expect(400);
    await h
      .http()
      .post(`${api}/admin/sessions/${sid}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Left the company' })
      .expect(200);
    await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(401);
    expect(
      await h.owner.auditLog.findFirst({ where: { tenantId: S.tenantId, action: 'auth.session_revoked' } }),
    ).toMatchObject({ reason: 'Left the company' });
  });

  it('an admin of another tenant cannot see or revoke this tenant’s devices or sessions', async () => {
    const X = await seedTestTenant(h, 'XTEN');
    const victim = await login(h, X.code);
    const device = await h.owner.device.findFirst({ where: { deviceKey: victim.deviceId } });
    const otherAdmin = await webLogin(h, T.code, T.adminEmail);
    const list = await h.http().get(`${api}/admin/devices`).set(otherAdmin.headers).expect(200);
    expect(list.body.data.some((d: { id: string }) => d.id === device!.id)).toBe(false);
    await h
      .http()
      .post(`${api}/admin/devices/${device!.id}/revoke`)
      .set(otherAdmin.headers)
      .send({ reason: 'x', wipe: false })
      .expect(404);
    const victimSession = await h.owner.session.findFirst({ where: { tenantId: X.tenantId, revokedAt: null } });
    await h
      .http()
      .post(`${api}/admin/sessions/${victimSession!.id}/revoke`)
      .set(otherAdmin.headers)
      .send({ reason: 'x' })
      .expect(404);
    await h.http().get(`${api}/mobile/bootstrap`).set(victim.headers).expect(200);
    await h.http().get(`${api}/admin/users/${X.userId}/login-history`).set(otherAdmin.headers).expect(404);
  });
});
