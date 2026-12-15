import { randomUUID } from 'node:crypto';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import { toErrorEnvelope } from '../../src/common/errors/error-envelope.js';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  WEB,
  webLogin,
} from '../support/harness.js';
import { setRoleChannel } from '../support/rbac.js';

const api = '/api/v1';

describeDb('Phase 2 tenant auth: password, channels, lockout, reset, sessions, discovery', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;

  beforeAll(async () => {
    h = await createHarness();
    T = await seedTestTenant(h, 'PWD', { domain: `pwd-${randomUUID().slice(0, 6)}.example.test` });
  });
  afterAll(async () => h.close());

  it('discover by e-mail resolves a VERIFIED tenant domain only', async () => {
    const domain = (await h.owner.tenantDomain.findFirst({ where: { tenantId: T.tenantId } }))!.domain;
    const r = await h
      .http()
      .post(`${api}/auth/discover`)
      .send({ email: `someone@${domain.toUpperCase()}` })
      .expect(200);
    expect(r.body.data).toEqual({
      tenantName: `Tenant ${T.code}`,
      orgCode: T.code,
      loginMethods: ['OTP', 'PASSWORD'],
      passwordPolicy: { minLength: 8, upper: true, lower: true, digit: true, special: false },
      branding: { primaryColor: '#0F5C57', secondaryColor: null, logoUrl: null, appName: null },
      country: 'IN',
    });
    await h.http().post(`${api}/auth/discover`).send({ email: 'x@unknown-domain.example' }).expect(404);
    const unverified = `unverified-${randomUUID().slice(0, 6)}.example.test`;
    await h.owner.tenantDomain.create({ data: { tenantId: T.tenantId, domain: unverified } });
    await h
      .http()
      .post(`${api}/auth/discover`)
      .send({ email: `a@${unverified}` })
      .expect(404);
    const bad = await h.http().post(`${api}/auth/discover`).send({ email: 'not-an-email' }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('password login by mobile, employee code or e-mail; org admin is Web + Mobile (I.11, approval keys)', async () => {
    const byEmail = await webLogin(h, T.code, T.adminEmail);
    const me = await h.http().get(`${api}/auth/me`).set(byEmail.headers).expect(200);
    expect(me.body.data).toMatchObject({
      user: { id: T.adminId, email: T.adminEmail, profileConfirmedAt: null },
      tenant: { id: T.tenantId, orgCode: T.code, status: 'ACTIVE' },
      channels: ['WEB', 'MOBILE'],
      roles: [{ key: 'ORG_ADMIN', name: 'Organization Admin' }],
    });
    await webLogin(h, T.code, '9876543212');
    await webLogin(h, T.code, 'emp-1-a'); // employee code, case-insensitive
    // The Org Admin holds BOTH keys (dashboards, approvals) → calculated and seeded channel Web + Mobile.
    const mob = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(ANDROID())
      .send({ orgCode: T.code, identifier: T.adminEmail, password: DEMO_PASSWORD });
    expect(mob.body.error?.code).not.toBe('CHANNEL_NOT_ALLOWED');
    expect(mob.status).toBe(200);
  });

  it('field employee cannot log in on web (CHANNEL_NOT_ALLOWED) but can on mobile; manager can use both', async () => {
    const web = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(WEB)
      .send({ orgCode: T.code, identifier: '9876543210', password: DEMO_PASSWORD })
      .expect(403);
    expect(web.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    const hist = await h.owner.loginHistory.findFirst({
      where: { userId: T.userId, failureReason: 'CHANNEL_NOT_ALLOWED' },
    });
    expect(hist).toMatchObject({ success: false, method: 'PASSWORD', channel: 'WEB', identifier: '******3210' });
    // OTP on web is refused the same way
    const otpWeb = await h
      .http()
      .post(`${api}/auth/otp/verify`)
      .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' });
    expect([401, 403]).toContain(otpWeb.status);

    await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(ANDROID())
      .send({ orgCode: T.code, identifier: 'EMP-1', password: DEMO_PASSWORD })
      .expect(200);
    const mgrWeb = await webLogin(h, T.code, '9876543211');
    const me = await h.http().get(`${api}/auth/me`).set(mgrWeb.headers).expect(200);
    expect(me.body.data.channels).toEqual(['WEB', 'MOBILE']);
    await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(ANDROID())
      .send({ orgCode: T.code, identifier: '9876543211', password: DEMO_PASSWORD })
      .expect(200);
  });

  it('the session channel is enforced on every request (mobile token on web → CHANNEL_NOT_ALLOWED)', async () => {
    const mgr = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(ANDROID())
      .send({ orgCode: T.code, identifier: '9876543211', password: DEMO_PASSWORD })
      .expect(200);
    const r = await h
      .http()
      .get(`${api}/auth/me`)
      .set({ ...WEB, Authorization: `Bearer ${mgr.body.data.accessToken}` })
      .expect(403);
    expect(r.body.error).toMatchObject({ code: 'CHANNEL_NOT_ALLOWED', details: { sessionChannel: 'MOBILE' } });
    // role change takes effect immediately: manager role made WEB-only → mobile session refused
    const s = await login(h, T.code); // field employee mobile session works
    await h.http().get(`${api}/auth/me`).set(s.headers).expect(200);
    // Phase 4: the login channel is the role's CONFIRMED channel; a role change always bumps authz_version.
    await setRoleChannel(h, T.tenantId, T.roleId, 'WEB');
    try {
      const denied = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(403);
      expect(denied.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    } finally {
      await setRoleChannel(h, T.tenantId, T.roleId, 'MOBILE');
    }
  });

  it('wrong credentials → INVALID_CREDENTIALS (no enumeration); 5 failures lock the account (ACCOUNT_LOCKED 423)', async () => {
    const L = await seedTestTenant(h, 'LOCK');
    const attempt = (password: string) =>
      h
        .http()
        .post(`${api}/auth/password/login`)
        .set(WEB)
        .send({ orgCode: L.code, identifier: L.adminEmail, password });
    const unknown = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(WEB)
      .send({ orgCode: L.code, identifier: 'nobody@x.test', password: 'whatever' })
      .expect(401);
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
    for (let i = 1; i <= 4; i++) {
      const r = await attempt('Wrong@1234').expect(401);
      expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
    }
    const fifth = await attempt('Wrong@1234').expect(423);
    expect(fifth.body.error).toMatchObject({ code: 'ACCOUNT_LOCKED', details: { retryAfterSeconds: 900 } });
    const correct = await attempt(DEMO_PASSWORD).expect(423);
    expect(correct.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(fifth.headers['retry-after']).toBeUndefined();

    const events = await h.owner.outboxEvent.count({
      where: { tenantId: L.tenantId, eventType: 'security.suspicious_login' },
    });
    expect(events).toBe(1);
    const audit = await h.owner.auditLog.findFirst({ where: { tenantId: L.tenantId, action: 'auth.account_locked' } });
    expect(audit).toMatchObject({ channel: 'WEB', entityId: L.adminId });
    const history = await h.owner.loginHistory.count({ where: { tenantId: L.tenantId } });
    expect(history).toBe(7); // unknown + 5 wrong + 1 locked
    // lock expires → login works again and the counter resets
    await h.owner.user.update({ where: { id: L.adminId }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    await attempt(DEMO_PASSWORD).expect(200);
    expect((await h.owner.user.findUnique({ where: { id: L.adminId } }))!.failedLoginCount).toBe(0);
  });

  it('wrong OTPs count toward lockout too', async () => {
    const L = await seedTestTenant(h, 'OTPL');
    await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: L.code, mobile: '9876543210' })
      .expect(200);
    const verify = () =>
      h
        .http()
        .post(`${api}/auth/otp/verify`)
        .set(ANDROID())
        .send({ orgCode: L.code, mobile: '9876543210', otp: '000000' });
    for (let i = 0; i < 4; i++) await verify().expect(401);
    const locked = await verify().expect(423);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
    // Contract C7 (2026-12-14): a locked account gets the normal 200 on OTP request, but no OTP is created / sent.
    const before = await h.owner.otpChallenge.count({ where: { tenantId: L.tenantId } });
    const req = await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: L.code, mobile: '9876543210' });
    expect(req.status).toBe(200);
    expect(await h.owner.otpChallenge.count({ where: { tenantId: L.tenantId } })).toBe(before);
  });

  it('forgot / reset password: same response for unknown mobile, policy enforced, all sessions revoked', async () => {
    const R = await seedTestTenant(h, 'RST');
    const unknown = await h
      .http()
      .post(`${api}/auth/password/forgot`)
      .send({ orgCode: R.code, mobile: '9000000001' })
      .expect(200);
    const known = await h
      .http()
      .post(`${api}/auth/password/forgot`)
      .send({ orgCode: R.code, mobile: '9876543211' })
      .expect(200);
    expect(unknown.body.data).toEqual(known.body.data);
    const before = await webLogin(h, R.code, '9876543211');

    const weak = await h
      .http()
      .post(`${api}/auth/password/reset`)
      .send({ orgCode: R.code, mobile: '9876543211', otp: '123456', newPassword: 'short' })
      .expect(422);
    expect(weak.body.error).toMatchObject({ code: 'PASSWORD_POLICY_FAILED' });
    expect(weak.body.error.details.rules).toEqual(['minLength', 'upper', 'digit']);
    const wrongOtp = await h
      .http()
      .post(`${api}/auth/password/reset`)
      .send({ orgCode: R.code, mobile: '9876543211', otp: '999999', newPassword: 'NewPass@2027' })
      .expect(401);
    expect(wrongOtp.body.error.code).toBe('INVALID_CREDENTIALS');
    await h
      .http()
      .post(`${api}/auth/password/reset`)
      .send({ orgCode: R.code, mobile: '9876543211', otp: '123456', newPassword: 'NewPass@2027' })
      .expect(200);
    await h.http().get(`${api}/auth/me`).set(before.headers).expect(401);
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: before.refreshToken }).expect(401);
    await webLogin(h, R.code, '9876543211', 'NewPass@2027');
    await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(WEB)
      .send({ orgCode: R.code, identifier: '9876543211', password: DEMO_PASSWORD })
      .expect(401);
    // the reset OTP is single use
    await h
      .http()
      .post(`${api}/auth/password/reset`)
      .send({ orgCode: R.code, mobile: '9876543211', otp: '123456', newPassword: 'Another@2028' })
      .expect(401);
  });

  it('change password keeps the current session and signs out the others', async () => {
    const C = await seedTestTenant(h, 'CHG');
    const a = await webLogin(h, C.code, C.adminEmail);
    const b = await webLogin(h, C.code, C.adminEmail);
    const wrong = await h
      .http()
      .post(`${api}/auth/password/change`)
      .set(a.headers)
      .send({ currentPassword: 'nope', newPassword: 'Changed@2027' })
      .expect(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    await h
      .http()
      .post(`${api}/auth/password/change`)
      .set(a.headers)
      .send({ currentPassword: DEMO_PASSWORD, newPassword: 'weak' })
      .expect(422);
    await h
      .http()
      .post(`${api}/auth/password/change`)
      .set(a.headers)
      .send({ currentPassword: DEMO_PASSWORD, newPassword: 'Changed@2027' })
      .expect(200);
    await h.http().get(`${api}/auth/me`).set(a.headers).expect(200);
    await h.http().get(`${api}/auth/me`).set(b.headers).expect(401);
  });

  it('own sessions: list with current flag, revoke own, cannot revoke someone else’s', async () => {
    const S = await seedTestTenant(h, 'SESS');
    const a = await webLogin(h, S.code, '9876543211');
    const b = await webLogin(h, S.code, '9876543211');
    const list = await h.http().get(`${api}/auth/sessions`).set(a.headers).expect(200);
    const sessions = list.body.data as { id: string; current: boolean; channel: string; ip: string | null }[];
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((x) => x.current)).toHaveLength(1);
    const other = sessions.find((x) => !x.current)!;
    expect(other).toMatchObject({ channel: 'WEB', ip: expect.any(String) });
    await h.http().delete(`${api}/auth/sessions/${other.id}`).set(a.headers).expect(200);
    await h.http().get(`${api}/auth/me`).set(b.headers).expect(401);
    await h.http().get(`${api}/auth/me`).set(a.headers).expect(200);

    const admin = await webLogin(h, S.code, S.adminEmail);
    const adminSessions = await h.http().get(`${api}/auth/sessions`).set(admin.headers).expect(200);
    const adminCurrent = (adminSessions.body.data as { id: string; current: boolean }[]).find((x) => x.current)!;
    const forbidden = await h.http().delete(`${api}/auth/sessions/${adminCurrent.id}`).set(a.headers).expect(404);
    expect(forbidden.body.error.code).toBe('NOT_FOUND');
    await h.http().get(`${api}/auth/me`).set(admin.headers).expect(200);
    await h.http().delete(`${api}/auth/sessions/not-a-uuid`).set(a.headers).expect(400);
  });

  it('login methods come from tenant policy (OTP only → password login FORBIDDEN)', async () => {
    const O = await seedTestTenant(h, 'OTPO', { security: { loginMethods: ['OTP'], maxDevicesPerUser: 20 } });
    const d = await h.http().post(`${api}/auth/discover`).send({ orgCode: O.code }).expect(200);
    expect(d.body.data.loginMethods).toEqual(['OTP']);
    const r = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(WEB)
      .send({ orgCode: O.code, identifier: O.adminEmail, password: DEMO_PASSWORD })
      .expect(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
  });

  it('inactive account → ACCOUNT_INACTIVE (after a correct password); existing sessions stop working', async () => {
    const I = await seedTestTenant(h, 'INAC');
    const s = await webLogin(h, I.code, '9876543211');
    await h.owner.user.update({ where: { id: I.managerId }, data: { status: 'SUSPENDED' } });
    const r = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(WEB)
      .send({ orgCode: I.code, identifier: '9876543211', password: DEMO_PASSWORD })
      .expect(403);
    expect(r.body.error).toMatchObject({ code: 'ACCOUNT_INACTIVE', details: { status: 'SUSPENDED' } });
    const me = await h.http().get(`${api}/auth/me`).set(s.headers).expect(403);
    expect(me.body.error.code).toBe('ACCOUNT_INACTIVE');
  });

  it('mobile is unique among ACTIVE users of a tenant (idx_users_active_mobile); inactive duplicates allowed', async () => {
    const U = await seedTestTenant(h, 'UNIQ');
    const app = createPrismaClient(h.appUrl);
    try {
      const err = await withTenantTx(app, U.tenantId, (tx) =>
        tx.user.create({
          data: { tenantId: U.tenantId, employeeCode: 'DUP-1', name: 'Dup', mobile: '9876543210', status: 'ACTIVE' },
        }),
      ).catch((e: unknown) => e);
      expect(toErrorEnvelope(err, 'r').body.error.code).toBe('DUPLICATE');
      await withTenantTx(app, U.tenantId, (tx) =>
        tx.user.create({
          data: { tenantId: U.tenantId, employeeCode: 'OLD-1', name: 'Exited', mobile: '9876543210', status: 'EXITED' },
        }),
      );
      // the active account is still the one that logs in
      await login(h, U.code);
    } finally {
      await app.$disconnect();
    }
  });
});
