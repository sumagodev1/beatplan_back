import { ANDROID, createHarness, describeDb, type Harness, login, seedTestTenant } from '../support/harness.js';

describeDb('Tenant auth, sessions, devices, org status', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;

  beforeAll(async () => {
    h = await createHarness();
    T = await seedTestTenant(h, 'AUTH');
  });
  afterAll(async () => h.close());

  it('discover → otp/request → otp/verify issues a 15-minute access token + refresh token', async () => {
    const d = await h.http().post('/api/v1/auth/discover').send({ orgCode: T.code.toLowerCase() }).expect(200);
    expect(d.body.data).toEqual({
      tenantName: `Tenant ${T.code}`,
      orgCode: T.code,
      loginMethods: ['OTP', 'PASSWORD'],
      passwordPolicy: { minLength: 8, upper: true, lower: true, digit: true, special: false },
      branding: { primaryColor: '#0F5C57', secondaryColor: null, logoUrl: null, appName: null },
      country: 'IN',
    });
    await h.http().post('/api/v1/auth/discover').send({ orgCode: 'NOPE999' }).expect(404);
    const r = await h
      .http()
      .post('/api/v1/auth/otp/request')
      .send({ orgCode: T.code, mobile: '9876543210' })
      .expect(200);
    expect(r.body.data).toMatchObject({ resendAfterSeconds: 0, expiresInSeconds: 300 });
    // Contract C7 (2026-12-14): an unknown mobile gets the same 200 response (nothing is sent; verify fails).
    const unknown = await h
      .http()
      .post('/api/v1/auth/otp/request')
      .send({ orgCode: T.code, mobile: '9000000000' })
      .expect(200);
    expect(unknown.body.data).toEqual(r.body.data);
    const v = await h
      .http()
      .post('/api/v1/auth/otp/verify')
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' })
      .expect(200);
    expect(v.body.data).toMatchObject({
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
      expiresIn: 900,
    });
  });

  it('wrong OTP fails with attempts remaining; OTP is single use', async () => {
    await h.http().post('/api/v1/auth/otp/request').send({ orgCode: T.code, mobile: '9876543210' }).expect(200);
    const bad = await h
      .http()
      .post('/api/v1/auth/otp/verify')
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210', otp: '000000' })
      .expect(401);
    expect(bad.body.error).toMatchObject({ code: 'INVALID_CREDENTIALS', details: { attemptsRemaining: 4 } });
    await h
      .http()
      .post('/api/v1/auth/otp/verify')
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' })
      .expect(200);
    await h
      .http()
      .post('/api/v1/auth/otp/verify')
      .set(ANDROID())
      .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' })
      .expect(401);
  });

  it('protected routes require a token; garbage token → UNAUTHENTICATED', async () => {
    const r = await h.http().get('/api/v1/mobile/bootstrap').expect(401);
    expect(r.body.error.code).toBe('UNAUTHENTICATED');
    await h.http().get('/api/v1/mobile/bootstrap').set('Authorization', 'Bearer x.y.z').expect(401);
  });

  it('refresh rotates; reusing an old refresh token revokes the whole session (reuse detection)', async () => {
    const s = await login(h, T.code);
    const r1 = await h.http().post('/api/v1/auth/refresh').send({ refreshToken: s.refreshToken }).expect(200);
    const rotated = r1.body.data.refreshToken as string;
    expect(rotated).not.toBe(s.refreshToken);
    // Contract C5 (2026-12-14): re-presenting a token whose child was never used is a retried lost response (grace
    // window); reuse is detected once the child has been used — so the legitimate client rotates once more first.
    const r2 = await h.http().post('/api/v1/auth/refresh').send({ refreshToken: rotated }).expect(200);
    const rotated2 = r2.body.data.refreshToken as string;
    const reuse = await h.http().post('/api/v1/auth/refresh').send({ refreshToken: s.refreshToken }).expect(401);
    expect(reuse.body.error).toMatchObject({ code: 'UNAUTHENTICATED', details: { reason: 'REFRESH_TOKEN_REUSE' } });
    // the legitimate (rotated) token is now dead too, and so is the access token's session
    const dead = await h.http().post('/api/v1/auth/refresh').send({ refreshToken: rotated2 }).expect(401);
    expect(dead.body.error.details.reason).toBe('REFRESH_TOKEN_REUSE');
    await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(401);
    const audits = await h.owner.auditLog.count({
      where: { tenantId: T.tenantId, action: 'auth.refresh_reuse_detected' },
    });
    expect(audits).toBe(1);
  });

  it('logout revokes the session', async () => {
    const s = await login(h, T.code);
    await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(200);
    await h.http().post('/api/v1/auth/logout').send({ refreshToken: s.refreshToken }).expect(200);
    await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(401);
    await h.http().post('/api/v1/auth/refresh').send({ refreshToken: s.refreshToken }).expect(401);
  });

  it('bootstrap returns the mobile contract built from seeded data', async () => {
    const s = await login(h, T.code);
    const r = await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(200);
    expect(r.body.data).toMatchObject({
      user: { id: T.userId, mobile: '9876543210', employeeCode: 'EMP-1' },
      tenant: { id: T.tenantId, code: T.code, branding: { primaryColor: '#0F5C57' } },
      policies: { allowOfflineAttendance: true, visitRadiusMeters: 200 },
    });
    expect(r.body.data.permissions).toContain('visit.record.create');
    expect(r.body.data.workflows.visit.transitions).toContainEqual({
      from: 'PLANNED',
      to: 'IN_PROGRESS',
      action: 'check_in',
    });
    expect(r.body.data.workflows.visit.states[0]).toMatchObject({
      code: 'PLANNED',
      category: 'OPEN',
      labels: { en: 'Planned', hi: expect.any(String), mr: expect.any(String) },
    });
  });

  it('mobile requests need a registered device; revoked device → DEVICE_REVOKED', async () => {
    const s = await login(h, T.code, '9876543210', false);
    const noDevice = await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(403);
    expect(noDevice.body.error.code).toBe('DEVICE_NOT_ALLOWED');
    await h
      .http()
      .post('/api/v1/mobile/devices/register')
      .set(s.headers)
      .send({ deviceId: s.deviceId, platform: 'android', model: 'X' })
      .expect(200);
    await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(200);
    // another (unregistered) device id cannot ride on this session
    await h
      .http()
      .get('/api/v1/mobile/bootstrap')
      .set({ ...s.headers, 'X-Device-Id': 'someone-elses-device' })
      .expect(403);

    await h.owner.device.updateMany({
      where: { deviceKey: s.deviceId },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    const revoked = await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(403);
    expect(revoked.body.error).toMatchObject({ code: 'DEVICE_REVOKED', details: { wipe: false } });
    const refresh = await h.http().post('/api/v1/auth/refresh').send({ refreshToken: s.refreshToken }).expect(403);
    expect(refresh.body.error.code).toBe('DEVICE_REVOKED');
    const reregister = await h
      .http()
      .post('/api/v1/mobile/devices/register')
      .set(s.headers)
      .send({ deviceId: s.deviceId, platform: 'android' })
      .expect(403);
    expect(reregister.body.error.code).toBe('DEVICE_REVOKED');
  });

  it('suspended / expired organizations are blocked (login and protected routes)', async () => {
    const S = await seedTestTenant(h, 'SUSP');
    const s = await login(h, S.code);
    await h.owner.tenant.update({ where: { id: S.tenantId }, data: { status: 'SUSPENDED' } });
    const r = await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(403);
    expect(r.body.error.code).toBe('TENANT_SUSPENDED');
    const d = await h.http().post('/api/v1/auth/discover').send({ orgCode: S.code }).expect(403);
    expect(d.body.error.code).toBe('TENANT_SUSPENDED');
    await h.http().post('/api/v1/auth/refresh').send({ refreshToken: s.refreshToken }).expect(403);
    await h.owner.tenant.update({ where: { id: S.tenantId }, data: { status: 'EXPIRED' } });
    const e = await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(403);
    expect(e.body.error).toMatchObject({ code: 'TENANT_SUSPENDED', details: { status: 'EXPIRED' } });
  });

  it('the tenant comes from the token only — X-Organization-Code / body cannot switch tenants', async () => {
    const other = await seedTestTenant(h, 'OTHR');
    const s = await login(h, T.code);
    const r = await h
      .http()
      .get('/api/v1/mobile/bootstrap')
      .set({ ...s.headers, 'X-Organization-Code': other.code })
      .expect(200);
    expect(r.body.data.tenant.code).toBe(T.code);
  });

  it('every response carries X-Request-Id and a meta.requestId', async () => {
    const r = await h.http().get('/api/v1/health').set('X-Request-Id', 'trace-abc-123').expect(200);
    expect(r.headers['x-request-id']).toBe('trace-abc-123');
    expect(r.body.meta.requestId).toBe('trace-abc-123');
    const ready = await h.http().get('/api/v1/health/ready').expect(200);
    expect(ready.body.data).toEqual({ status: 'ready', checks: { database: 'up' } });
    const nf = await h.http().get('/api/v1/does-not-exist').set(ANDROID()).expect(404);
    expect(nf.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND', retryable: false } });
  });
});
