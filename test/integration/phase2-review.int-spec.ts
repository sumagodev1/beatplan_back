import { randomUUID } from 'node:crypto';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  WEB,
  webLogin,
} from '../support/harness.js';

/**
 * End-of-Phase-2 review fixes: shared contract decisions C1–C10 (docs/generated/PHASE2_CONTRACT.md) and the security
 * audit / code review findings (atomic lockout, reset policy-first, trust proxy, audit device id, …).
 */
const api = '/api/v1';

describeDb('Phase 2 review fixes (contract C1–C10 + security audit)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  // ───────────────────────── C1 / C2: admin rows ─────────────────────────

  it('C1/C2: admin device rows carry wipeRequested; admin session rows carry user {id,name,employeeCode}', async () => {
    const T = await seedTestTenant(h, 'C12');
    const s = await login(h, T.code);
    const admin = await webLogin(h, T.code, T.adminEmail);
    const [device] = (await h.http().get(`${api}/admin/devices`).set(admin.headers).expect(200)).body.data;
    expect(device).toMatchObject({ wipeRequested: false, user: { id: T.userId, employeeCode: 'EMP-1' } });
    await h
      .http()
      .post(`${api}/admin/devices/${device.id}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Lost', wipe: true })
      .expect(200)
      .expect((r) => expect(r.body.data.wipeRequested).toBe(true));

    const sessions = (await h.http().get(`${api}/admin/sessions`).set(admin.headers).expect(200)).body.data as {
      userId: string;
      user: { id: string; name: string; employeeCode: string };
    }[];
    const own = sessions.find((x) => x.userId === T.adminId)!;
    expect(own.user).toEqual({ id: T.adminId, name: 'Org Admin', employeeCode: 'EMP-1-A' });
    expect(s.deviceId).toBeTruthy();
  });

  // ───────────────────────── C4: details.reason on 401 ─────────────────────────

  it('C4: refresh and session-check 401s carry details.reason', async () => {
    const T = await seedTestTenant(h, 'C4R');
    // TOKEN_INVALID: unknown token id
    const [tid] = (await login(h, T.code)).refreshToken.split('.');
    const unknown = await h
      .http()
      .post(`${api}/auth/refresh`)
      .send({ refreshToken: `${tid}.${randomUUID()}.${'A'.repeat(43)}` })
      .expect(401);
    expect(unknown.body.error.details).toEqual({ reason: 'TOKEN_INVALID' });

    // SESSION_REVOKED: logout, then refresh + protected call
    const a = await login(h, T.code);
    await h.http().post(`${api}/auth/logout`).send({ refreshToken: a.refreshToken }).expect(200);
    const r1 = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: a.refreshToken }).expect(401);
    expect(r1.body.error.details.reason).toBe('SESSION_REVOKED');
    const g1 = await h.http().get(`${api}/mobile/bootstrap`).set(a.headers).expect(401);
    expect(g1.body.error.details.reason).toBe('SESSION_REVOKED');

    // SESSION_EXPIRED
    const b = await login(h, T.code);
    const [, bId] = b.refreshToken.split('.');
    const tok = await h.owner.refreshToken.findUniqueOrThrow({ where: { id: bId! } });
    await h.owner.session.update({ where: { id: tok.sessionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const r2 = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: b.refreshToken }).expect(401);
    expect(r2.body.error.details.reason).toBe('SESSION_EXPIRED');
    const g2 = await h.http().get(`${api}/mobile/bootstrap`).set(b.headers).expect(401);
    expect(g2.body.error.details.reason).toBe('SESSION_EXPIRED');

    // garbage bearer token
    const g3 = await h.http().get(`${api}/auth/me`).set({ Authorization: 'Bearer x.y.z' }).expect(401);
    expect(g3.body.error.details.reason).toBe('TOKEN_INVALID');
  });

  it('C4: platform refresh / guard 401s carry details.reason', async () => {
    const sa = await platformLogin(h);
    await h.http().post(`${api}/platform/auth/logout`).send({ refreshToken: sa.refreshToken }).expect(200);
    const r = await h.http().post(`${api}/platform/auth/refresh`).send({ refreshToken: sa.refreshToken }).expect(401);
    expect(r.body.error.details.reason).toBe('SESSION_REVOKED');
    const g = await h.http().get(`${api}/platform/auth/me`).set(sa.headers).expect(401);
    expect(g.body.error.details.reason).toBe('SESSION_REVOKED');
  });

  // ───────────────────────── C7: no OTP enumeration ─────────────────────────

  it('C7: unknown / inactive / locked mobiles get the same OTP response, nothing is sent, verify → INVALID_CREDENTIALS', async () => {
    const T = await seedTestTenant(h, 'C7E');
    const req = (mobile: string, path = 'request') =>
      h.http().post(`${api}/auth/otp/${path}`).set(ANDROID()).send({ orgCode: T.code, mobile });
    const real = await req('9876543210').expect(200);
    await h.owner.user.update({ where: { id: T.managerId }, data: { status: 'INACTIVE' } });
    await h.owner.user.update({
      where: { id: T.adminId },
      data: { lockedUntil: new Date(Date.now() + 600_000) },
    });
    for (const mobile of ['9000000001', '9876543211', '9876543212']) {
      for (const path of ['request', 'resend']) {
        const r = await req(mobile, path).expect(200);
        expect(r.body).toMatchObject({ success: true, data: real.body.data });
      }
    }
    expect(await h.owner.otpChallenge.count({ where: { userId: { in: [T.managerId, T.adminId] } } })).toBe(0);
    for (const mobile of ['9000000001', '9876543211', '9876543212']) {
      const v = await h
        .http()
        .post(`${api}/auth/otp/verify`)
        .set(ANDROID())
        .send({ orgCode: T.code, mobile, otp: '123456' })
        .expect(401);
      expect(v.body.error.code).toBe('INVALID_CREDENTIALS');
    }
  });

  it('C7 decision: on a locked account a wrong OTP is INVALID_CREDENTIALS (not counted); only the correct code reveals ACCOUNT_LOCKED', async () => {
    const T = await seedTestTenant(h, 'C7L');
    await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210' })
      .expect(200);
    const lockedUntil = new Date(Date.now() + 600_000);
    await h.owner.user.update({ where: { id: T.userId }, data: { lockedUntil, failedLoginCount: 0 } });
    const verify = (otp: string) =>
      h.http().post(`${api}/auth/otp/verify`).set(ANDROID()).send({ orgCode: T.code, mobile: '9876543210', otp });
    const wrong = await verify('000000').expect(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    const right = await verify('123456').expect(423);
    expect(right.body.error.code).toBe('ACCOUNT_LOCKED');
    const u = await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } });
    expect(u.failedLoginCount).toBe(0);
    expect(u.lockedUntil!.getTime()).toBe(lockedUntil.getTime());
  });

  // ───────────────────────── C8: /mobile/* channel + register ─────────────────────────

  it('C8: /mobile/* needs a MOBILE session; register needs body.deviceId === X-Device-Id; no re-binding', async () => {
    const T = await seedTestTenant(h, 'C8M');
    const web = await webLogin(h, T.code, '9876543211'); // manager: WEB + MOBILE roles
    for (const call of [
      h.http().get(`${api}/mobile/bootstrap`).set(web.headers),
      h.http().get(`${api}/mobile/sync/pull?dataset=visits`).set(web.headers),
      h.http().post(`${api}/mobile/devices/heartbeat`).set(web.headers).send({ appVersion: '1', appBuild: 1 }),
      h.http().patch(`${api}/mobile/profile/confirm`).set(web.headers).send({}),
    ]) {
      const r = await call;
      expect(r.status).toBe(403);
      expect(r.body.error).toMatchObject({ code: 'CHANNEL_NOT_ALLOWED', details: { required: 'MOBILE' } });
    }

    const s = await login(h, T.code, '9876543210', false);
    const mismatch = await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set(s.headers)
      .send({ deviceId: `other-${randomUUID()}`, platform: 'android' })
      .expect(400);
    expect(mismatch.body.error.code).toBe('VALIDATION_FAILED');
    await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set(s.headers)
      .send({ deviceId: s.deviceId, platform: 'android' })
      .expect(200);
    // same device again: idempotent
    await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set(s.headers)
      .send({ deviceId: s.deviceId, platform: 'android' })
      .expect(200);
    // the same session tries to bind a second installation
    const other = `test-device-${randomUUID()}`;
    const rebind = await h
      .http()
      .post(`${api}/mobile/devices/register`)
      .set({ ...s.headers, 'X-Device-Id': other })
      .send({ deviceId: other, platform: 'android' })
      .expect(403);
    expect(rebind.body.error).toMatchObject({
      code: 'DEVICE_NOT_ALLOWED',
      details: { reason: 'SESSION_BOUND_TO_OTHER_DEVICE' },
    });
    expect(await h.owner.device.count({ where: { tenantId: T.tenantId, deviceKey: other } })).toBe(0);
  });

  // ───────────────────────── C9: profile e-mail + unique identifiers ─────────────────────────

  it('C9: profile e-mail is one-time; e-mail of another ACTIVE user → DUPLICATE; name stays editable', async () => {
    const T = await seedTestTenant(h, 'C9P');
    const s = await login(h, T.code);
    const dup = await h
      .http()
      .patch(`${api}/mobile/profile/confirm`)
      .set(s.headers)
      .send({ email: T.adminEmail.toUpperCase() })
      .expect(409);
    expect(dup.body.error.code).toBe('DUPLICATE');
    await h.http().patch(`${api}/mobile/profile/confirm`).set(s.headers).send({ email: 'field@c9.test' }).expect(200);
    const again = await h
      .http()
      .patch(`${api}/mobile/profile/confirm`)
      .set(s.headers)
      .send({ email: 'changed@c9.test' })
      .expect(409);
    expect(again.body.error.code).toBe('INVALID_TRANSITION');
    // same e-mail (any case) and a name change are fine after confirmation
    await h
      .http()
      .patch(`${api}/mobile/profile/confirm`)
      .set(s.headers)
      .send({ email: 'FIELD@c9.test', name: 'Field User 2' })
      .expect(200);
    const u = await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } });
    expect(u).toMatchObject({ email: 'field@c9.test', name: 'Field User 2' });
  });

  it('C9: partial unique indexes — e-mail / employee code unique (case-insensitive) among ACTIVE users of a tenant', async () => {
    const T = await seedTestTenant(h, 'C9I');
    const base = { tenantId: T.tenantId, name: 'Dup', status: 'ACTIVE' as const };
    await expect(
      h.owner.user.create({
        data: { ...base, employeeCode: 'X-1', mobile: '9811111111', email: T.adminEmail.toUpperCase() },
      }),
    ).rejects.toThrow();
    await expect(
      h.owner.user.create({ data: { ...base, employeeCode: 'emp-1', mobile: '9811111112' } }),
    ).rejects.toThrow();
    // an INACTIVE account may keep the same e-mail (history), and login still resolves the ACTIVE one
    await h.owner.user.create({
      data: { ...base, status: 'INACTIVE', employeeCode: 'X-2', mobile: '9811111113', email: T.adminEmail },
    });
    await webLogin(h, T.code, T.adminEmail);
  });

  // ───────────────────────── Lockout / OTP atomicity ─────────────────────────

  it('parallel wrong OTPs never exceed OTP_MAX_ATTEMPTS on one challenge', async () => {
    const T = await seedTestTenant(h, 'OPAR');
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } });
    const pd = t.policyDefaults as { auth: Record<string, unknown> } & Record<string, unknown>;
    await h.owner.tenant.update({
      where: { id: T.tenantId },
      data: { policyDefaults: { ...pd, auth: { ...pd.auth, lockout: { maxFailedAttempts: 50, lockoutMinutes: 15 } } } },
    });
    await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210' })
      .expect(200);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        h
          .http()
          .post(`${api}/auth/otp/verify`)
          .set(ANDROID())
          .send({ orgCode: T.code, mobile: '9876543210', otp: '000000' }),
      ),
    );
    expect(results.filter((r) => r.status === 401)).toHaveLength(5);
    const limited = results.filter((r) => r.status === 429);
    expect(limited).toHaveLength(5);
    expect(limited[0]!.body.error.details).toMatchObject({ retryAfterSeconds: expect.any(Number) });
    const ch = await h.owner.otpChallenge.findFirstOrThrow({ where: { userId: T.userId } });
    expect(ch.attempts).toBe(5);
  });

  it('a wrong current password on /auth/password/change counts toward lockout', async () => {
    const T = await seedTestTenant(h, 'PCHG');
    const web = await webLogin(h, T.code, T.adminEmail);
    const change = (currentPassword: string) =>
      h
        .http()
        .post(`${api}/auth/password/change`)
        .set(web.headers)
        .send({ currentPassword, newPassword: 'Changed@2027' });
    for (let i = 0; i < 4; i++) {
      const r = await change('Wrong@1234').expect(401);
      expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
    }
    const locked = await change('Wrong@1234').expect(423);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
    await change(DEMO_PASSWORD).expect(423);
    const hist = await h.owner.loginHistory.count({ where: { userId: T.adminId, method: 'PASSWORD_CHANGE' } });
    expect(hist).toBe(6);
  });

  // ───────────────────────── Password reset ─────────────────────────

  it('reset checks the password policy before any user lookup (same answer for unknown and known mobiles)', async () => {
    const T = await seedTestTenant(h, 'RPOL');
    for (const mobile of ['9000000002', '9876543211']) {
      const r = await h
        .http()
        .post(`${api}/auth/password/reset`)
        .send({ orgCode: T.code, mobile, otp: '123456', newPassword: 'weak' })
        .expect(422);
      expect(r.body.error.code).toBe('PASSWORD_POLICY_FAILED');
    }
  });

  it('forgot / reset are refused (FORBIDDEN) when the organization does not allow PASSWORD login', async () => {
    const T = await seedTestTenant(h, 'RNOP', { security: { loginMethods: ['OTP'], maxDevicesPerUser: 20 } });
    const f = await h
      .http()
      .post(`${api}/auth/password/forgot`)
      .send({ orgCode: T.code, mobile: '9876543211' })
      .expect(403);
    expect(f.body.error.code).toBe('FORBIDDEN');
    const r = await h
      .http()
      .post(`${api}/auth/password/reset`)
      .send({ orgCode: T.code, mobile: '9876543211', otp: '123456', newPassword: 'Strong@2027' })
      .expect(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
  });

  it('password-reset OTPs are capped per user per day (silently: same 200, nothing new sent)', async () => {
    const T = await seedTestTenant(h, 'RCAP');
    for (let i = 0; i < 7; i++) {
      await h.http().post(`${api}/auth/password/forgot`).send({ orgCode: T.code, mobile: '9876543211' }).expect(200);
    }
    expect(await h.owner.otpChallenge.count({ where: { userId: T.managerId, purpose: 'PASSWORD_RESET' } })).toBe(5);
  });

  // ───────────────────────── Trust proxy / audit context ─────────────────────────

  it('TRUST_PROXY defaults to false: X-Forwarded-For does not change the recorded client IP', async () => {
    const T = await seedTestTenant(h, 'TPRX');
    await h
      .http()
      .post(`${api}/auth/password/login`)
      .set({ ...WEB, 'X-Forwarded-For': '203.0.113.77' })
      .send({ orgCode: T.code, identifier: T.adminEmail, password: DEMO_PASSWORD })
      .expect(200);
    const row = await h.owner.loginHistory.findFirstOrThrow({ where: { userId: T.adminId, success: true } });
    expect(row.ip).not.toBe('203.0.113.77');
  });

  it('audit rows record the verified device PK; the raw X-Device-Id is metadata.clientDeviceId', async () => {
    const T = await seedTestTenant(h, 'AUDD');
    const s = await login(h, T.code);
    const device = await h.owner.device.findFirstOrThrow({ where: { tenantId: T.tenantId, deviceKey: s.deviceId } });
    const row = await h.owner.auditLog.findFirstOrThrow({
      where: { tenantId: T.tenantId, action: 'device.registered' },
    });
    expect(row.deviceId).toBe(device.id);
    expect(row.metadata).toMatchObject({ clientDeviceId: s.deviceId });
  });

  it('login_history.user_id must belong to the same tenant (composite FK)', async () => {
    const A = await seedTestTenant(h, 'LHA');
    const B = await seedTestTenant(h, 'LHB');
    await expect(
      h.owner.loginHistory.create({
        data: {
          tenantId: A.tenantId,
          userId: B.userId,
          identifier: 'x',
          method: 'OTP',
          channel: 'MOBILE',
          success: false,
        },
      }),
    ).rejects.toThrow();
    await h.owner.loginHistory.create({
      data: { tenantId: A.tenantId, userId: null, identifier: 'x', method: 'OTP', channel: 'MOBILE', success: false },
    });
  });

  // ───────────────────────── Platform audit ─────────────────────────

  it('platform: own session revoke is audited with the actor; maintenance / app-version changes require a reason (E9)', async () => {
    const sa = await platformLogin(h);
    const second = await platformLogin(h);
    void second;
    const sessions = (await h.http().get(`${api}/platform/auth/sessions`).set(sa.headers).expect(200)).body.data as {
      id: string;
    }[];
    await h.http().delete(`${api}/platform/auth/sessions/${sessions[0]!.id}`).set(sa.headers).expect(200);
    const audit = await h.owner.platformAuditLog.findFirstOrThrow({
      where: { action: 'platform.auth.session_revoked', entityId: sessions[0]!.id },
    });
    expect(audit.actorPlatformUserId).toBe(sa.id);

    const admin = await platformLogin(h);
    const T = await seedTestTenant(h, 'PRSN');
    const w = await h
      .http()
      .post(`${api}/platform/maintenance/enable`)
      .set(admin.headers)
      .send({
        scope: 'TENANT',
        tenantId: T.tenantId,
        platforms: ['web'],
        message: { en: 'Short window' },
        startsAt: new Date(Date.now() + 3_600_000).toISOString(),
        allowLogin: true,
        reason: 'Planned DB upgrade',
      })
      .expect(200);
    await h
      .http()
      .post(`${api}/platform/maintenance/disable`)
      .set(admin.headers)
      .send({ id: w.body.data.id, reason: 'Cancelled' })
      .expect(200);
    const reasons = await h.owner.platformAuditLog.findMany({
      where: { entityId: w.body.data.id },
      orderBy: { createdAt: 'asc' },
      select: { action: true, reason: true },
    });
    expect(reasons).toEqual([
      { action: 'platform.maintenance.enabled', reason: 'Planned DB upgrade' },
      { action: 'platform.maintenance.disabled', reason: 'Cancelled' },
    ]);
    // Close-out E9: the reason is required (min 5 characters) on every release / maintenance change.
    for (const reason of [undefined, 'abc']) {
      const r = await h
        .http()
        .post(`${api}/platform/maintenance/disable`)
        .set(admin.headers)
        .send({ id: w.body.data.id, reason })
        .expect(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
    }
  });
});
