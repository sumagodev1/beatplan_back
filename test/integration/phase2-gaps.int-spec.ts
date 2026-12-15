import { randomUUID } from 'node:crypto';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  platformUser,
  seedTestTenant,
  WEB,
  webLogin,
} from '../support/harness.js';
import { setRoleChannel } from '../support/rbac.js';

/**
 * Phase 2 contract paths that the first-round suites did not cover (test-engineer review, end of Phase 2):
 * OTP expiry / challenge exhaustion, configurable lockout thresholds, concurrency on lockout / refresh / device
 * binding, refresh-time channel + account checks, platform ↔ tenant token separation on refresh, org lifecycle
 * via the platform API (EXPIRED / ARCHIVED), device revoke without wipe, force update on heartbeat.
 */
const api = '/api/v1';

describeDb('Phase 2 gaps: OTP, lockout, refresh, channels, lifecycle, devices', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const setLockout = async (tenantId: string, lockout: { maxFailedAttempts: number; lockoutMinutes: number }) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const pd = t.policyDefaults as { auth: Record<string, unknown> } & Record<string, unknown>;
    await h.owner.tenant.update({
      where: { id: tenantId },
      data: { policyDefaults: { ...pd, auth: { ...pd.auth, lockout } } },
    });
  };

  // ───────────────────────────── OTP ─────────────────────────────

  it('expired OTP → INVALID_CREDENTIALS, history OTP_EXPIRED, does not count toward lockout', async () => {
    const T = await seedTestTenant(h, 'OEXP');
    await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210' })
      .expect(200);
    await h.owner.otpChallenge.updateMany({
      where: { userId: T.userId, consumedAt: null },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const r = await h
      .http()
      .post(`${api}/auth/otp/verify`)
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' })
      .expect(401);
    expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(r.body.error.details?.attemptsRemaining).toBeUndefined();
    const hist = await h.owner.loginHistory.findFirst({ where: { userId: T.userId, failureReason: 'OTP_EXPIRED' } });
    expect(hist).toMatchObject({ success: false, method: 'OTP', channel: 'MOBILE' });
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).failedLoginCount).toBe(0);
  });

  it('/auth/otp/resend behaves like request and supersedes the previous challenge (only one open)', async () => {
    const T = await seedTestTenant(h, 'ORSD');
    const a = await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210' })
      .expect(200);
    const b = await h
      .http()
      .post(`${api}/auth/otp/resend`)
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210' })
      .expect(200);
    expect(b.body.data).toEqual(a.body.data);
    expect(await h.owner.otpChallenge.count({ where: { userId: T.userId, consumedAt: null } })).toBe(1);
    expect(await h.owner.otpChallenge.count({ where: { userId: T.userId } })).toBe(2);
    // Contract C7 (2026-12-14) supersedes the earlier NOT_FOUND: an unknown number gets the same 200 response and
    // nothing is sent (no enumeration on the login OTP either).
    const unknown = await h
      .http()
      .post(`${api}/auth/otp/resend`)
      .send({ orgCode: T.code, mobile: '9000000009' })
      .expect(200);
    expect(unknown.body.data).toEqual(a.body.data);
    const bad = await h.http().post(`${api}/auth/otp/resend`).send({ orgCode: T.code, mobile: '12' }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('a challenge with all attempts used → RATE_LIMITED (request a new OTP) when lockout is higher than OTP attempts', async () => {
    const T = await seedTestTenant(h, 'OATT');
    await setLockout(T.tenantId, { maxFailedAttempts: 20, lockoutMinutes: 15 });
    await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210' })
      .expect(200);
    const verify = (otp: string) =>
      h.http().post(`${api}/auth/otp/verify`).set(ANDROID()).send({ orgCode: T.code, mobile: '9876543210', otp });
    const remaining: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await verify('000000').expect(401);
      remaining.push(r.body.error.details.attemptsRemaining as number);
    }
    expect(remaining).toEqual([4, 3, 2, 1, 0]);
    // even the correct code no longer works on this challenge
    const exhausted = await verify('123456').expect(429);
    expect(exhausted.body.error.code).toBe('RATE_LIMITED');
    // a new OTP works
    await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210' })
      .expect(200);
    await verify('123456').expect(200);
  });

  // ───────────────────────────── Lockout ─────────────────────────────

  it('lockout threshold and duration come from tenant policy data (3 attempts / 2 min)', async () => {
    const T = await seedTestTenant(h, 'LPOL');
    await setLockout(T.tenantId, { maxFailedAttempts: 3, lockoutMinutes: 2 });
    const attempt = (password: string) =>
      h
        .http()
        .post(`${api}/auth/password/login`)
        .set(WEB)
        .send({ orgCode: T.code, identifier: T.adminEmail, password });
    await attempt('Wrong@1234').expect(401);
    await attempt('Wrong@1234').expect(401);
    const locked = await attempt('Wrong@1234').expect(423);
    expect(locked.body.error).toMatchObject({ code: 'ACCOUNT_LOCKED', details: { retryAfterSeconds: 120 } });
    const user = await h.owner.user.findUniqueOrThrow({ where: { id: T.adminId } });
    expect(user.lockedUntil!.getTime() - Date.now()).toBeGreaterThan(100_000);
    expect(user.lockedUntil!.getTime() - Date.now()).toBeLessThanOrEqual(120_000);
  });

  it('after the lock expires a fresh set of attempts applies (one wrong password does not re-lock)', async () => {
    const T = await seedTestTenant(h, 'LEXP');
    const attempt = (password: string) =>
      h
        .http()
        .post(`${api}/auth/password/login`)
        .set(WEB)
        .send({ orgCode: T.code, identifier: T.adminEmail, password });
    for (let i = 0; i < 4; i++) await attempt('Wrong@1234').expect(401);
    await attempt('Wrong@1234').expect(423);
    await h.owner.user.update({ where: { id: T.adminId }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    const r = await attempt('Wrong@1234').expect(401);
    expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
    await attempt(DEMO_PASSWORD).expect(200);
  });

  // Review decision 2026-12-14: reset is refused while the account is locked (ACCOUNT_LOCKED; no OTP is even sent),
  // so reset cannot be used to keep guessing past a lock. After the lock expires a reset clears the failure counter.
  it('password reset is refused while locked; after the lock expires reset works and clears the counter', async () => {
    const T = await seedTestTenant(h, 'LRST');
    await h.owner.user.update({
      where: { id: T.managerId },
      data: { lockedUntil: new Date(Date.now() + 600_000), failedLoginCount: 0 },
    });
    await h.http().post(`${api}/auth/password/forgot`).send({ orgCode: T.code, mobile: '9876543211' }).expect(200);
    expect(await h.owner.otpChallenge.count({ where: { userId: T.managerId } })).toBe(0);
    const refused = await h
      .http()
      .post(`${api}/auth/password/reset`)
      .send({ orgCode: T.code, mobile: '9876543211', otp: '123456', newPassword: 'Unlock@2027' })
      .expect(423);
    expect(refused.body.error.code).toBe('ACCOUNT_LOCKED');
    await h.owner.user.update({
      where: { id: T.managerId },
      data: { lockedUntil: new Date(Date.now() - 1000), failedLoginCount: 3 },
    });
    await h.http().post(`${api}/auth/password/forgot`).send({ orgCode: T.code, mobile: '9876543211' }).expect(200);
    await h
      .http()
      .post(`${api}/auth/password/reset`)
      .send({ orgCode: T.code, mobile: '9876543211', otp: '123456', newPassword: 'Unlock@2027' })
      .expect(200);
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: T.managerId } })).failedLoginCount).toBe(0);
    await webLogin(h, T.code, '9876543211', 'Unlock@2027');
  });

  /**
   * BUG (reported): the lockout counter is read-modify-write (auth.service.ts recordFailure → registerFailure(user.
   * failedLoginCount) then UPDATE failedLoginCount = n+1) on a row read without a lock, so parallel wrong attempts
   * overwrite each other and an attacker can make far more than maxFailedAttempts guesses without being locked.
   */
  it('parallel wrong passwords still lock the account (no lost updates on the failure counter)', async () => {
    const T = await seedTestTenant(h, 'LPAR');
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () =>
        h
          .http()
          .post(`${api}/auth/password/login`)
          .set(WEB)
          .send({ orgCode: T.code, identifier: T.adminEmail, password: 'Wrong@1234' }),
      ),
    );
    for (const r of attempts) expect([401, 423]).toContain(r.status);
    const after = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(WEB)
      .send({ orgCode: T.code, identifier: T.adminEmail, password: DEMO_PASSWORD });
    expect(after.status).toBe(423); // 12 wrong attempts > 5 → must be locked
  });

  it('platform: parallel wrong passwords still lock the Super Admin account', async () => {
    const u = await platformUser(h);
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () =>
        h.http().post(`${api}/platform/auth/login`).set(WEB).send({ email: u.email, password: 'Wrong!pass1' }),
      ),
    );
    for (const r of attempts) expect([401, 423]).toContain(r.status);
    const after = await h
      .http()
      .post(`${api}/platform/auth/login`)
      .set(WEB)
      .send({ email: u.email, password: u.password });
    expect(after.status).toBe(423);
  });

  // ───────────────────────────── Refresh ─────────────────────────────

  it('concurrent refreshes with the same token: never 5xx, never a reuse alarm, one live token at the end', async () => {
    const T = await seedTestTenant(h, 'RCON');
    const s = await login(h, T.code);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken })),
    );
    const statuses = results.map((r) => r.status).sort();
    // BUG (reported): auth.service.ts refresh() runs Serializable without retry/mapping; the losers get a Postgres
    // serialization failure that surfaces as 500 INTERNAL_ERROR instead of 401.
    expect(results.map((r) => (r.body as { error?: { code?: string } }).error?.code)).not.toContain('INTERNAL_ERROR');
    for (const st of statuses) expect(st).toBeLessThan(500);
    // Contract C5 (2026-12-14) supersedes "exactly one wins": refreshes of the same token are serialized on its row
    // and a repeat within the grace window (child never used) is a retried lost response that gets a new sibling
    // pair, revoking the previous unused child. So every call may succeed, but only ONE refresh token stays live and
    // the session is never revoked by the race.
    for (const r of results.filter((x) => x.status !== 200)) expect(r.body.error.code).toBe('UNAUTHENTICATED');
    expect(statuses.filter((st) => st === 200).length).toBeGreaterThanOrEqual(1);
    const [, tokenId] = s.refreshToken.split('.');
    const first = await h.owner.refreshToken.findUniqueOrThrow({ where: { id: tokenId! } });
    const session = await h.owner.session.findUniqueOrThrow({ where: { id: first.sessionId } });
    expect(session.revokedAt).toBeNull();
    expect(await h.owner.refreshToken.count({ where: { sessionId: session.id, revokedAt: null, usedAt: null } })).toBe(
      1,
    );
  });

  it('grace window: a lost refresh response can be retried once; after the child is used the old token is reuse', async () => {
    const T = await seedTestTenant(h, 'RGRC');
    const s = await login(h, T.code);
    const lost = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
    const retry = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
    // the "lost" child was revoked when the sibling was issued
    const lostDead = await h
      .http()
      .post(`${api}/auth/refresh`)
      .send({ refreshToken: lost.body.data.refreshToken as string })
      .expect(401);
    expect(lostDead.body.error.details.reason).toBe('REFRESH_TOKEN_REUSE');
    // presenting a revoked child is reuse → the family is gone, including the sibling
    await h
      .http()
      .post(`${api}/auth/refresh`)
      .send({ refreshToken: retry.body.data.refreshToken as string })
      .expect(401);
  });

  it('grace window: retry works, and once the sibling is used the original token triggers reuse detection', async () => {
    const T = await seedTestTenant(h, 'RGR2');
    const s = await login(h, T.code);
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
    const retry = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
    const next = await h
      .http()
      .post(`${api}/auth/refresh`)
      .send({ refreshToken: retry.body.data.refreshToken as string })
      .expect(200);
    const reuse = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(401);
    expect(reuse.body.error.details.reason).toBe('REFRESH_TOKEN_REUSE');
    const after = await h
      .http()
      .post(`${api}/auth/refresh`)
      .send({ refreshToken: next.body.data.refreshToken as string })
      .expect(401);
    expect(after.body.error.details.reason).toBe('REFRESH_TOKEN_REUSE');
  });

  it('grace window: outside REFRESH_REUSE_GRACE_SECONDS a used token is reuse even if its child is unused', async () => {
    const T = await seedTestTenant(h, 'RGR3');
    const s = await login(h, T.code);
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
    const [, id] = s.refreshToken.split('.');
    await h.owner.refreshToken.update({ where: { id: id! }, data: { usedAt: new Date(Date.now() - 31_000) } });
    const r = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(401);
    expect(r.body.error).toMatchObject({ code: 'UNAUTHENTICATED', details: { reason: 'REFRESH_TOKEN_REUSE' } });
  });

  it('platform refresh has the same grace window', async () => {
    const sa = await platformLogin(h);
    await h.http().post(`${api}/platform/auth/refresh`).send({ refreshToken: sa.refreshToken }).expect(200);
    const retry = await h
      .http()
      .post(`${api}/platform/auth/refresh`)
      .send({ refreshToken: sa.refreshToken })
      .expect(200);
    await h
      .http()
      .post(`${api}/platform/auth/refresh`)
      .send({ refreshToken: retry.body.data.refreshToken as string })
      .expect(200);
    const reuse = await h
      .http()
      .post(`${api}/platform/auth/refresh`)
      .send({ refreshToken: sa.refreshToken })
      .expect(401);
    expect(reuse.body.error.details.reason).toBe('REFRESH_TOKEN_REUSE');
  });

  it('a tampered refresh secret is rejected WITHOUT revoking the legitimate session', async () => {
    const T = await seedTestTenant(h, 'RTMP');
    const s = await login(h, T.code);
    const [tid, id] = s.refreshToken.split('.');
    const forged = `${tid}.${id}.${'A'.repeat(43)}`;
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: forged }).expect(401);
    const garbage = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: 'garbage' }).expect(400);
    expect(garbage.body.error.code).toBe('VALIDATION_FAILED');
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
  });

  it('expired refresh token / expired session → 401', async () => {
    const T = await seedTestTenant(h, 'REXP');
    const a = await login(h, T.code);
    const [, aId] = a.refreshToken.split('.');
    await h.owner.refreshToken.update({ where: { id: aId! }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: a.refreshToken }).expect(401);

    const b = await login(h, T.code);
    const [, bId] = b.refreshToken.split('.');
    const tok = await h.owner.refreshToken.findUniqueOrThrow({ where: { id: bId! } });
    await h.owner.session.update({ where: { id: tok.sessionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: b.refreshToken }).expect(401);
    await h.http().get(`${api}/mobile/bootstrap`).set(b.headers).expect(401);
  });

  it('refresh re-checks the account and the channel: inactive user → ACCOUNT_INACTIVE, channel removed → CHANNEL_NOT_ALLOWED', async () => {
    const T = await seedTestTenant(h, 'RCHK');
    const s = await login(h, T.code);
    await h.owner.user.update({ where: { id: T.userId }, data: { status: 'INACTIVE' } });
    const inactive = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(403);
    expect(inactive.body.error).toMatchObject({ code: 'ACCOUNT_INACTIVE', details: { status: 'INACTIVE' } });
    await h.owner.user.update({ where: { id: T.userId }, data: { status: 'ACTIVE' } });

    // Phase 4: the login channel is the role's CONFIRMED channel; a role change always bumps authz_version.
    await setRoleChannel(h, T.tenantId, T.roleId, 'WEB');
    try {
      const ch = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(403);
      expect(ch.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    } finally {
      await setRoleChannel(h, T.tenantId, T.roleId, 'MOBILE');
    }
    // the failed checks did not burn the token
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
  });

  it('a web (manager) session cannot be used with a mobile platform header', async () => {
    const T = await seedTestTenant(h, 'WMOB');
    const web = await webLogin(h, T.code, '9876543211');
    const r = await h
      .http()
      .get(`${api}/auth/me`)
      .set({ ...ANDROID(), Authorization: `Bearer ${web.accessToken}`, 'X-Device-Id': 'x' })
      .expect(403);
    expect(r.body.error).toMatchObject({ code: 'CHANNEL_NOT_ALLOWED', details: { sessionChannel: 'WEB' } });
  });

  // ───────────────────────────── Platform audience ─────────────────────────────

  it('platform and tenant refresh tokens never cross; platform auth refuses mobile headers on every endpoint', async () => {
    const T = await seedTestTenant(h, 'PXR');
    const sa = await platformLogin(h);
    const tenant = await webLogin(h, T.code, T.adminEmail);
    expect(sa.refreshToken.startsWith('plt.')).toBe(true);
    await h.http().post(`${api}/auth/refresh`).send({ refreshToken: sa.refreshToken }).expect(401);
    await h.http().post(`${api}/platform/auth/refresh`).send({ refreshToken: tenant.refreshToken }).expect(401);
    // logout with the other realm's token is a no-op, not a cross-realm revoke
    await h.http().post(`${api}/auth/logout`).send({ refreshToken: sa.refreshToken }).expect(200);
    await h.http().get(`${api}/platform/auth/me`).set(sa.headers).expect(200);

    for (const call of [
      h.http().post(`${api}/platform/auth/refresh`).set(ANDROID()).send({ refreshToken: sa.refreshToken }),
      h
        .http()
        .get(`${api}/platform/auth/me`)
        .set({ ...ANDROID(), Authorization: `Bearer ${sa.accessToken}` }),
      h
        .http()
        .post(`${api}/platform/auth/password/forgot`)
        .set({ 'X-App-Platform': 'ios', 'X-App-Build': '1' })
        .send({ email: sa.email }),
    ]) {
      const r = await call;
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    }
    // the refused refresh did not consume the token
    await h.http().post(`${api}/platform/auth/refresh`).set(WEB).send({ refreshToken: sa.refreshToken }).expect(200);
  });

  // ───────────────────────────── Org lifecycle ─────────────────────────────

  it('EXPIRED via the platform API: revokes sessions, login + discover + refresh → TENANT_SUSPENDED(EXPIRED)', async () => {
    const sa = await platformLogin(h);
    const T = await seedTestTenant(h, 'EXPD');
    const s = await login(h, T.code);
    const r = await h
      .http()
      .post(`${api}/platform/tenants/${T.tenantId}/status`)
      .set(sa.headers)
      .send({ status: 'EXPIRED', reason: 'Contract ended' })
      .expect(200);
    expect(r.body.data).toMatchObject({ status: 'EXPIRED', revokedSessions: 1 });
    for (const call of [
      h.http().post(`${api}/auth/discover`).send({ orgCode: T.code }),
      h.http().post(`${api}/auth/otp/request`).set(ANDROID()).send({ orgCode: T.code, mobile: '9876543210' }),
      h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken }),
      h.http().get(`${api}/mobile/bootstrap`).set(s.headers),
    ]) {
      const res = await call;
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ code: 'TENANT_SUSPENDED', details: { status: 'EXPIRED' } });
    }
    const same = await h
      .http()
      .post(`${api}/platform/tenants/${T.tenantId}/status`)
      .set(sa.headers)
      .send({ status: 'EXPIRED', reason: 'again' })
      .expect(409);
    expect(same.body.error.code).toBe('INVALID_TRANSITION');
    await h
      .http()
      .post(`${api}/platform/tenants/${randomUUID()}/status`)
      .set(sa.headers)
      .send({ status: 'SUSPENDED', reason: 'x' })
      .expect(404);
  });

  it('ARCHIVED via the platform API keeps sessions; housekeeping writes allowed (heartbeat, logout, own session revoke)', async () => {
    const sa = await platformLogin(h);
    const T = await seedTestTenant(h, 'ARCV');
    const s = await login(h, T.code);
    const r = await h
      .http()
      .post(`${api}/platform/tenants/${T.tenantId}/status`)
      .set(sa.headers)
      .send({ status: 'ARCHIVED', reason: 'Read-only retention' })
      .expect(200);
    expect(r.body.data).toMatchObject({ status: 'ARCHIVED', revokedSessions: 0 });
    const d = await h.http().post(`${api}/auth/discover`).send({ orgCode: T.code }).expect(200);
    expect(d.body.data.orgCode).toBe(T.code);
    await h.http().get(`${api}/auth/me`).set(s.headers).expect(200);
    await h
      .http()
      .post(`${api}/mobile/devices/heartbeat`)
      .set(s.headers)
      .send({ appVersion: '1.0.0', appBuild: 1 })
      .expect(200);
    const web = await webLogin(h, T.code, T.adminEmail);
    const adminWrite = await h
      .http()
      .post(`${api}/admin/devices/${randomUUID()}/reactivate`)
      .set(web.headers)
      .send({ reason: 'x' })
      .expect(403); // session / device REVOKE stay allowed on ARCHIVED (@AllowArchivedWrite); reactivate is a write
    expect(adminWrite.body.error).toMatchObject({ code: 'TENANT_SUSPENDED', details: { status: 'ARCHIVED' } });
    await h.http().post(`${api}/auth/logout`).send({ refreshToken: s.refreshToken }).expect(200);
    await h.http().get(`${api}/auth/me`).set(s.headers).expect(401);
  });

  // ───────────────────────────── Devices ─────────────────────────────

  it('revoke WITHOUT wipe → DEVICE_REVOKED wipe:false; a second revoke can upgrade to wipe; unknown id 404; bad id 400', async () => {
    const T = await seedTestTenant(h, 'RNW', { security: { maxDevicesPerUser: 1 } });
    const s = await login(h, T.code);
    const admin = await webLogin(h, T.code, T.adminEmail);
    const [device] = (await h.http().get(`${api}/admin/devices`).set(admin.headers).expect(200)).body.data;
    await h
      .http()
      .post(`${api}/admin/devices/${device.id}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Employee left', wipe: false })
      .expect(200);
    const r = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(403);
    expect(r.body.error).toMatchObject({ code: 'DEVICE_REVOKED', details: { wipe: false } });

    await h
      .http()
      .post(`${api}/admin/devices/${device.id}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Data risk', wipe: true })
      .expect(200);
    const again = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(403);
    expect(again.body.error.details.wipe).toBe(true);
    expect(await h.owner.auditLog.count({ where: { tenantId: T.tenantId, action: 'device.revoked' } })).toBe(2);

    await h
      .http()
      .post(`${api}/admin/devices/${randomUUID()}/revoke`)
      .set(admin.headers)
      .send({ reason: 'x', wipe: false })
      .expect(404);
    await h
      .http()
      .post(`${api}/admin/devices/not-a-uuid/revoke`)
      .set(admin.headers)
      .send({ reason: 'x', wipe: false })
      .expect(400);
  });

  /**
   * Contract §4 reactivate: "old sessions stay revoked, the user signs in again". After reactivation the device is
   * ACTIVE with no wipe order, but an old session still answers DEVICE_REVOKED (tenant.guard.ts: revokeReason ===
   * DEVICE_REVOKED is mapped without looking at the device's current status). The app then shows "device revoked"
   * for an active device instead of a normal re-login. Expected: UNAUTHENTICATED once the device is ACTIVE again.
   */
  it('after reactivation an old session of that device answers UNAUTHENTICATED (sign in again), not DEVICE_REVOKED', async () => {
    const T = await seedTestTenant(h, 'RACT', { security: { maxDevicesPerUser: 1 } });
    const s = await login(h, T.code);
    const admin = await webLogin(h, T.code, T.adminEmail);
    const [device] = (await h.http().get(`${api}/admin/devices`).set(admin.headers).expect(200)).body.data;
    await h
      .http()
      .post(`${api}/admin/devices/${device.id}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Lost', wipe: true })
      .expect(200);
    await h
      .http()
      .post(`${api}/admin/devices/${device.id}/reactivate`)
      .set(admin.headers)
      .send({ reason: 'Found' })
      .expect(200);
    const r = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers);
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('UNAUTHENTICATED');
    const rr = await h.http().post(`${api}/auth/refresh`).send({ refreshToken: s.refreshToken });
    expect(rr.status).toBe(401);
  });

  /**
   * BUG (reported): devices.service.ts register() counts ACTIVE devices and then inserts in the same READ COMMITTED
   * transaction without a lock, so two first-time registrations racing each other both see 0 and both succeed —
   * the binding policy (maxPerUser = 1) is exceeded.
   */
  it('device limit holds under concurrent registration of two new devices', async () => {
    const T = await seedTestTenant(h, 'DRACE', { security: { maxDevicesPerUser: 1 } });
    const a = await login(h, T.code, '9876543210', false);
    const b = await login(h, T.code, '9876543210', false);
    const results = await Promise.all(
      [a, b].map((s) =>
        h
          .http()
          .post(`${api}/mobile/devices/register`)
          .set(s.headers)
          .send({ deviceId: s.deviceId, platform: 'android', model: 'Race' }),
      ),
    );
    const ok = results.filter((r) => r.status === 200).length;
    expect(ok).toBe(1);
    expect(await h.owner.device.count({ where: { tenantId: T.tenantId, userId: T.userId, status: 'ACTIVE' } })).toBe(1);
  });

  it('a device bound to one user cannot be used by another user of the same tenant', async () => {
    const T = await seedTestTenant(h, 'DSHR');
    const field = await login(h, T.code);
    const mgr = await login(h, T.code, '9876543211', false);
    // manager presents the field employee's installation id without registering it
    const r = await h
      .http()
      .get(`${api}/mobile/bootstrap`)
      .set({ ...mgr.headers, 'X-Device-Id': field.deviceId })
      .expect(403);
    expect(r.body.error.code).toBe('DEVICE_NOT_ALLOWED');
  });

  // ───────────────────────────── Force update / maintenance by build ─────────────────────────────

  it('force update applies to heartbeat and sync by build number; login stays reachable so the app can show the gate', async () => {
    const T = await seedTestTenant(h, 'FUPD');
    const s = await login(h, T.code);
    const row = await h.owner.appVersion.findUniqueOrThrow({ where: { platform: 'android' } });
    await h.owner.appVersion.update({
      where: { platform: 'android' },
      data: { minimumSupportedBuild: 5, latestBuild: 9 },
    });
    try {
      const old = { ...s.headers, 'X-App-Build': '4' };
      const hb = await h
        .http()
        .post(`${api}/mobile/devices/heartbeat`)
        .set(old)
        .send({ appVersion: '1.0.0', appBuild: 4 })
        .expect(426);
      expect(hb.body.error).toMatchObject({
        code: 'FORCE_UPDATE_REQUIRED',
        retryable: false,
        details: { currentBuild: 4, minimumSupportedBuild: 5 },
      });
      await h.http().get(`${api}/mobile/sync/pull?dataset=visits`).set(old).expect(426);
      // build 5 == minimum passes; a version NAME is never compared
      await h
        .http()
        .post(`${api}/mobile/devices/heartbeat`)
        .set({ ...s.headers, 'X-App-Build': '5', 'X-App-Version': '0.0.1' })
        .send({ appVersion: '0.0.1', appBuild: 5 })
        .expect(200);
      // the public app-config is always readable by the old build
      await h
        .http()
        .get(`${api}/app-config`)
        .set({ ...ANDROID(4) })
        .expect(200);
    } finally {
      await h.owner.appVersion.update({
        where: { platform: 'android' },
        data: { minimumSupportedBuild: row.minimumSupportedBuild, latestBuild: row.latestBuild },
      });
    }
  });
});
