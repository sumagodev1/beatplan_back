import type { ConsoleEmailAdapter } from '../../src/common/email/console-email.adapter.js';
import { EmailAdapter } from '../../src/common/email/email.adapter.js';
import { seedPlatformUser } from '../../prisma/seed-demo.js';
import {
  ANDROID,
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  platformUser,
  seedTestTenant,
  WEB,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';

describeDb('Platform (Super Admin) boundary', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;

  beforeAll(async () => {
    h = await createHarness();
    T = await seedTestTenant(h, 'PLAT');
  });
  afterAll(async () => h.close());

  it('dev seed Super Admin logs in on the web; response has the contract shape', async () => {
    await seedPlatformUser(h.owner, {
      email: 'superadmin@beatplan.local',
      name: 'Platform Super Admin',
      password: 'ChangeMe!2026',
    });
    const r = await h
      .http()
      .post(`${api}/platform/auth/login`)
      .set(WEB)
      .send({ email: 'SuperAdmin@beatplan.local', password: 'ChangeMe!2026' })
      .expect(200);
    expect(r.body.data).toMatchObject({
      accessToken: expect.any(String),
      refreshToken: expect.stringMatching(/^plt\./),
      expiresIn: 900,
      user: { email: 'superadmin@beatplan.local', name: 'Platform Super Admin', roles: ['SUPER_ADMIN'] },
    });
    const me = await h
      .http()
      .get(`${api}/platform/auth/me`)
      .set({ Authorization: `Bearer ${r.body.data.accessToken}` })
      .expect(200);
    expect(me.body.data.email).toBe('superadmin@beatplan.local');
  });

  it('Super Admin can never log in with X-App-Platform android / ios (CHANNEL_NOT_ALLOWED)', async () => {
    const u = await platformUser(h);
    for (const platform of ['android', 'ios']) {
      const r = await h
        .http()
        .post(`${api}/platform/auth/login`)
        .set({ ...ANDROID(), 'X-App-Platform': platform })
        .send({ email: u.email, password: u.password })
        .expect(403);
      expect(r.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    }
    const sa = await platformLogin(h);
    await h
      .http()
      .get(`${api}/platform/auth/me`)
      .set({ ...sa.headers, ...ANDROID() })
      .expect(403);
  });

  it('platform token on tenant routes → 401; tenant token on platform routes → 401; org admin cannot reach /platform/*', async () => {
    const sa = await platformLogin(h);
    for (const path of ['/auth/me', '/mobile/bootstrap', '/admin/devices']) {
      const r = await h.http().get(`${api}${path}`).set(sa.headers).expect(401);
      expect(r.body.error.code).toBe('UNAUTHENTICATED');
    }
    const admin = await webLogin(h, T.code, T.adminEmail);
    for (const path of ['/platform/auth/me', '/platform/app-versions', '/platform/maintenance']) {
      const r = await h.http().get(`${api}${path}`).set(admin.headers).expect(401);
      expect(r.body.error.code).toBe('UNAUTHENTICATED');
    }
    await h
      .http()
      .post(`${api}/platform/tenants/${T.tenantId}/status`)
      .set(admin.headers)
      .send({ status: 'SUSPENDED', reason: 'x' })
      .expect(401);
    const mobile = await login(h, T.code);
    await h.http().get(`${api}/platform/app-versions`).set(mobile.headers).expect(403); // android header refused first
    await h
      .http()
      .get(`${api}/platform/app-versions`)
      .set({ Authorization: mobile.headers.Authorization! })
      .expect(401);
    // tenant refresh tokens are not platform refresh tokens (and vice versa)
    await h.http().post(`${api}/platform/auth/refresh`).send({ refreshToken: admin.refreshToken }).expect(401);
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: sa.refreshToken }).expect(401);
  });

  it('platform role is required for administration (FORBIDDEN without SUPER_ADMIN)', async () => {
    const viewer = await platformLogin(h, ['SUPPORT_VIEWER']);
    await h.http().get(`${api}/platform/auth/me`).set(viewer.headers).expect(200);
    const r = await h.http().get(`${api}/platform/app-versions`).set(viewer.headers).expect(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
  });

  it('a deactivated Super Admin with a live session is refused on every request and on refresh (S04-060)', async () => {
    const sa = await platformLogin(h);
    await h.http().get(`${api}/platform/auth/me`).set(sa.headers).expect(200);
    await h.owner.platformUser.update({ where: { id: sa.id }, data: { status: 'INACTIVE' } });
    const me = await h.http().get(`${api}/platform/auth/me`).set(sa.headers);
    expect([401, 403]).toContain(me.status);
    await h.http().get(`${api}/platform/app-versions`).set(sa.headers).expect(me.status);
    const refresh = await h.http().post(`${api}/platform/auth/refresh`).send({ refreshToken: sa.refreshToken });
    expect([401, 403]).toContain(refresh.status);
    expect(refresh.body.data).toBeUndefined();
  });

  it('refresh rotates; reuse revokes the whole family (security event + platform audit)', async () => {
    const sa = await platformLogin(h);
    const r1 = await h.http().post(`${api}/platform/auth/refresh`).send({ refreshToken: sa.refreshToken }).expect(200);
    const rotated = r1.body.data.refreshToken as string;
    expect(rotated).not.toBe(sa.refreshToken);
    expect(r1.body.data.user.id).toBe(sa.id);
    // Contract C5: the legitimate client used its rotated token, so the old one is a real reuse (not a retry).
    const r2 = await h.http().post(`${api}/platform/auth/refresh`).send({ refreshToken: rotated }).expect(200);
    const reuse = await h
      .http()
      .post(`${api}/platform/auth/refresh`)
      .send({ refreshToken: sa.refreshToken })
      .expect(401);
    expect(reuse.body.error).toMatchObject({ code: 'UNAUTHENTICATED', details: { reason: 'REFRESH_TOKEN_REUSE' } });
    await h
      .http()
      .post(`${api}/platform/auth/refresh`)
      .send({ refreshToken: r2.body.data.refreshToken as string })
      .expect(401);
    await h.http().get(`${api}/platform/auth/me`).set(sa.headers).expect(401);
    expect(
      await h.owner.platformSecurityEvent.count({ where: { platformUserId: sa.id, type: 'REFRESH_TOKEN_REUSE' } }),
    ).toBe(1);
    expect(
      await h.owner.platformAuditLog.count({
        where: { actorPlatformUserId: sa.id, action: 'platform.auth.refresh_reuse_detected' },
      }),
    ).toBe(1);
  });

  it('5 failed logins lock the account for 15 minutes; login history records every attempt', async () => {
    const u = await platformUser(h);
    const attempt = (password: string) =>
      h.http().post(`${api}/platform/auth/login`).set(WEB).send({ email: u.email, password });
    for (let i = 0; i < 4; i++) {
      const r = await attempt('Wrong!pass1').expect(401);
      expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
    }
    const locked = await attempt('Wrong!pass1').expect(423);
    expect(locked.body.error).toMatchObject({ code: 'ACCOUNT_LOCKED', details: { retryAfterSeconds: 900 } });
    await attempt(u.password).expect(423);
    const history = await h.owner.platformLoginHistory.findMany({ where: { platformUserId: u.id } });
    expect(history).toHaveLength(6);
    expect(history.every((x) => !x.success)).toBe(true);
    expect(
      await h.owner.platformSecurityEvent.count({ where: { platformUserId: u.id, type: 'SUSPICIOUS_LOGIN' } }),
    ).toBe(1);
    const unknown = await h
      .http()
      .post(`${api}/platform/auth/login`)
      .set(WEB)
      .send({ email: 'ghost@beatplan.test', password: 'x' })
      .expect(401);
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('sessions list (current flag) and revoke; logout', async () => {
    const sa = await platformLogin(h);
    const second = await h
      .http()
      .post(`${api}/platform/auth/login`)
      .set(WEB)
      .send({ email: sa.email, password: sa.password })
      .expect(200);
    const list = await h.http().get(`${api}/platform/auth/sessions`).set(sa.headers).expect(200);
    const rows = list.body.data as { id: string; current: boolean }[];
    expect(rows).toHaveLength(2);
    const other = rows.find((r) => !r.current)!;
    await h.http().delete(`${api}/platform/auth/sessions/${other.id}`).set(sa.headers).expect(200);
    await h
      .http()
      .get(`${api}/platform/auth/me`)
      .set({ Authorization: `Bearer ${second.body.data.accessToken}` })
      .expect(401);
    await h.http().post(`${api}/platform/auth/logout`).send({ refreshToken: sa.refreshToken }).expect(200);
    await h.http().get(`${api}/platform/auth/me`).set(sa.headers).expect(401);
  });

  it('forgot / reset password via the e-mail adapter: no enumeration, policy, single use, revokes sessions', async () => {
    const mail = h.app.get<EmailAdapter, ConsoleEmailAdapter>(EmailAdapter);
    const sa = await platformLogin(h);
    const before = mail.sent.length;
    const ghost = await h
      .http()
      .post(`${api}/platform/auth/password/forgot`)
      .send({ email: 'ghost@beatplan.test' })
      .expect(200);
    expect(ghost.body.data).toEqual({ sent: true });
    expect(mail.sent.length).toBe(before);
    await h.http().post(`${api}/platform/auth/password/forgot`).send({ email: sa.email }).expect(200);
    const msg = mail.sent.at(-1)!;
    expect(msg.to).toBe(sa.email);
    const token = decodeURIComponent(/token=([^\s]+)/.exec(msg.text)![1]!);

    const weak = await h
      .http()
      .post(`${api}/platform/auth/password/reset`)
      .send({ token, newPassword: 'weakpassword' })
      .expect(422);
    expect(weak.body.error.details.rules).toEqual(expect.arrayContaining(['upper', 'digit', 'special']));
    await h
      .http()
      .post(`${api}/platform/auth/password/reset`)
      .send({ token, newPassword: 'Brand!New2027' })
      .expect(200);
    await h.http().get(`${api}/platform/auth/me`).set(sa.headers).expect(401);
    await h.http().post(`${api}/platform/auth/refresh`).send({ refreshToken: sa.refreshToken }).expect(401);
    await h
      .http()
      .post(`${api}/platform/auth/password/reset`)
      .send({ token, newPassword: 'Again!New2028' })
      .expect(401);
    await h
      .http()
      .post(`${api}/platform/auth/login`)
      .set(WEB)
      .send({ email: sa.email, password: 'Brand!New2027' })
      .expect(200);
  });

  it('suspending a tenant blocks login and revokes every token; reactivation does not revive them', async () => {
    const sa = await platformLogin(h);
    const S = await seedTestTenant(h, 'SUSP');
    const mobile = await login(h, S.code);
    const web = await webLogin(h, S.code, S.adminEmail);
    const noReason = await h
      .http()
      .post(`${api}/platform/tenants/${S.tenantId}/status`)
      .set(sa.headers)
      .send({ status: 'SUSPENDED' })
      .expect(400);
    expect(noReason.body.error.code).toBe('VALIDATION_FAILED');
    const r = await h
      .http()
      .post(`${api}/platform/tenants/${S.tenantId}/status`)
      .set(sa.headers)
      .send({ status: 'SUSPENDED', reason: 'Payment overdue' })
      .expect(200);
    expect(r.body.data).toMatchObject({ status: 'SUSPENDED', revokedSessions: 2 });
    const blocked = await h.http().get(`${api}/mobile/bootstrap`).set(mobile.headers).expect(403);
    expect(blocked.body.error).toMatchObject({ code: 'TENANT_SUSPENDED', details: { status: 'SUSPENDED' } });
    const loginBlocked = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(WEB)
      .send({ orgCode: S.code, identifier: S.adminEmail, password: 'Demo@1234' })
      .expect(403);
    expect(loginBlocked.body.error).toMatchObject({ code: 'TENANT_SUSPENDED', details: { status: 'SUSPENDED' } });
    expect(await h.owner.session.count({ where: { tenantId: S.tenantId, revokedAt: null } })).toBe(0);

    await h
      .http()
      .post(`${api}/platform/tenants/${S.tenantId}/status`)
      .set(sa.headers)
      .send({ status: 'ACTIVE', reason: 'Paid' })
      .expect(200);
    await h.http().get(`${api}/auth/me`).set(web.headers).expect(401);
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: mobile.refreshToken }).expect(401);
    const audit = await h.owner.platformAuditLog.findFirst({
      where: { entityId: S.tenantId, action: 'platform.tenant.status_changed' },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit).toMatchObject({ reason: 'Payment overdue', channel: 'WEB', actorPlatformUserId: sa.id });
    const tenantAudit = await h.owner.auditLog.findFirst({
      where: { tenantId: S.tenantId, action: 'tenant.status_changed' },
      orderBy: { createdAt: 'asc' },
    });
    expect(tenantAudit).toMatchObject({ reason: 'Payment overdue' });
    expect(tenantAudit!.ip).toBeTruthy();
  });

  it('archived tenant is read-only: login + GET allowed, writes → TENANT_SUSPENDED (ARCHIVED)', async () => {
    const A = await seedTestTenant(h, 'ARCH');
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { status: 'ARCHIVED' } });
    const s = await login(h, A.code);
    await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);
    await h.http().get(`${api}/mobile/sync/pull?dataset=visits`).set(s.headers).expect(200);
    const w = await h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations: [] }).expect(403);
    expect(w.body.error).toMatchObject({ code: 'TENANT_SUSPENDED', details: { status: 'ARCHIVED' } });
    const p = await h.http().patch(`${api}/mobile/profile/confirm`).set(s.headers).send({}).expect(403);
    expect(p.body.error.details.status).toBe('ARCHIVED');
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
  });
});
