import {
  ANDROID,
  createHarness,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
} from '../support/harness.js';

describeDb('App config + AppVersionGuard (integer build numbers from app_versions)', () => {
  let h: Harness;
  let s: Session;
  const setAndroid = (data: Record<string, unknown>) =>
    h.owner.appVersion.update({ where: { platform: 'android' }, data });

  beforeAll(async () => {
    h = await createHarness();
    const t = await seedTestTenant(h, 'VER');
    s = await login(h, t.code);
  });
  afterEach(async () => {
    await setAndroid({ latestBuild: 1, minimumSupportedBuild: 1, blockedBuilds: [], maintenanceMode: false });
  });
  afterAll(async () => h.close());

  const bootstrap = (build: number, extra: Record<string, string> = {}) =>
    h
      .http()
      .get('/api/v1/mobile/bootstrap')
      .set({ ...s.headers, ...ANDROID(build), ...extra });

  it('GET /app-config returns the platform row in the exact contract shape (public)', async () => {
    await setAndroid({
      latestBuild: 42,
      minimumSupportedBuild: 30,
      blockedBuilds: [35],
      latestVersionName: '1.4.0',
      configurationVersion: 9,
    });
    const r = await h.http().get('/api/v1/app-config').set(ANDROID(31)).expect(200);
    expect(r.body.success).toBe(true);
    expect(Object.keys(r.body.data).sort()).toEqual(
      [
        'blockedBuilds',
        'configurationVersion',
        // Phase 10 (N.1): the build from which sync push requires deviceTime (null = not required)
        'deviceTimeRequiredFromBuild',
        'latestBuild',
        'latestVersionName',
        'maintenanceMode',
        'message',
        'minimumSupportedBuild',
        'platform',
        'storeUrl',
      ].sort(),
    );
    expect(r.body.data).toMatchObject({
      platform: 'android',
      latestBuild: 42,
      minimumSupportedBuild: 30,
      blockedBuilds: [35],
      latestVersionName: '1.4.0',
      maintenanceMode: false,
      configurationVersion: 9,
    });
    expect(r.body.data.message).toHaveProperty('hi');
    const ios = await h
      .http()
      .get('/api/v1/app-config')
      .set({ 'X-App-Platform': 'ios', 'X-App-Build': '1' })
      .expect(200);
    expect(ios.body.data.platform).toBe('ios');
    await h.http().get('/api/v1/app-config').expect(400);
  });

  it('old build → FORCE_UPDATE_REQUIRED (HTTP 426, retryable false) on protected routes', async () => {
    await setAndroid({ latestBuild: 20, minimumSupportedBuild: 10 });
    const r = await bootstrap(9).expect(426);
    expect(r.body).toMatchObject({
      success: false,
      error: {
        code: 'FORCE_UPDATE_REQUIRED',
        retryable: false,
        details: { reason: 'BELOW_MINIMUM', currentBuild: 9, minimumSupportedBuild: 10 },
      },
      meta: { requestId: expect.any(String) },
    });
    const sync = await h
      .http()
      .get('/api/v1/mobile/sync/pull?dataset=visits')
      .set({ ...s.headers, ...ANDROID(9) });
    expect(sync.status).toBe(426);
  });

  it('blocked build → FORCE_UPDATE_REQUIRED even above the minimum', async () => {
    await setAndroid({ latestBuild: 20, minimumSupportedBuild: 10, blockedBuilds: [15] });
    const r = await bootstrap(15).expect(426);
    expect(r.body.error.details.reason).toBe('BLOCKED_BUILD');
  });

  it('recommended update (minimum <= build < latest) does NOT block', async () => {
    await setAndroid({ latestBuild: 20, minimumSupportedBuild: 10 });
    const r = await bootstrap(10).expect(200);
    expect(r.body.success).toBe(true);
  });

  it('maintenance blocks protected routes with MAINTENANCE_BLOCKED (503) but app-config stays readable', async () => {
    await setAndroid({ maintenanceMode: true });
    const r = await bootstrap(1).expect(503);
    expect(r.body.error).toMatchObject({ code: 'MAINTENANCE_BLOCKED', retryable: false });
    const cfg = await h.http().get('/api/v1/app-config').set(ANDROID(1)).expect(200);
    expect(cfg.body.data.maintenanceMode).toBe(true);
  });

  it('compares integer builds, never version strings', async () => {
    await setAndroid({ latestBuild: 100, minimumSupportedBuild: 99, latestVersionName: '1.9.0' });
    await bootstrap(100, { 'X-App-Version': '1.10.0' }).expect(200);
    await bootstrap(9, { 'X-App-Version': '9.9.9' }).expect(426);
  });

  it('rejects a non-integer X-App-Build', async () => {
    const r = await bootstrap(1, { 'X-App-Build': '1.0.3' }).expect(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });
});
