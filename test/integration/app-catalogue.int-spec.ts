import {
  ANDROID,
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  WEB,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';

describeDb('Platform app-version catalogue + maintenance windows', () => {
  let h: Harness;
  let sa: Awaited<ReturnType<typeof platformLogin>>;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;

  const reset = async () => {
    await h.owner.appRelease.deleteMany({});
    await h.owner.maintenanceWindow.updateMany({ where: { disabledAt: null }, data: { disabledAt: new Date() } });
    await h.owner.appVersion.updateMany({
      data: {
        latestBuild: 1,
        minimumSupportedBuild: 1,
        blockedBuilds: [],
        maintenanceMode: false,
        latestVersionName: '1.0.0',
      },
    });
  };

  beforeAll(async () => {
    h = await createHarness();
    await reset();
    sa = await platformLogin(h);
    A = await seedTestTenant(h, 'MNTA');
    B = await seedTestTenant(h, 'MNTB');
  });
  afterAll(async () => {
    await reset();
    await h.close();
  });

  const configVersion = async () =>
    (await h.owner.appVersion.findUnique({ where: { platform: 'android' } }))!.configurationVersion;

  it('catalogue change bumps configurationVersion, is audited; recommended update does not block; force does', async () => {
    const s = await login(h, A.code); // build 1
    const v0 = await configVersion();
    const created = await h
      .http()
      .post(`${api}/platform/app-versions`)
      .set(sa.headers)
      .send({
        reason: 'Release management test',
        platform: 'android',
        versionName: '1.1.0',
        buildNumber: 2,
        releaseNotes: 'Faster sync',
        storeUrl: 'https://play.google.com/store/apps/details?id=com.sumago.beatplan',
        forceUpdate: false,
      })
      .expect(200);
    expect(created.body.data).toMatchObject({
      platform: 'android',
      versionName: '1.1.0',
      buildNumber: 2,
      latestBuild: 2,
      minimumSupportedBuild: 1,
      forceUpdate: false,
      gracePeriodHours: null,
      configurationVersion: v0 + 1,
    });
    const audit = await h.owner.platformAuditLog.findFirst({
      where: { entityId: created.body.data.id, action: 'platform.app_version.created' },
    });
    expect(audit).toMatchObject({ actorPlatformUserId: sa.id, channel: 'WEB' });

    const cfg = await h.http().get(`${api}/app-config`).set(ANDROID(1)).expect(200);
    expect(cfg.body.data).toMatchObject({ latestBuild: 2, latestVersionName: '1.1.0', configurationVersion: v0 + 1 });
    // recommended update (1 < latest 2, >= minimum 1) does NOT block
    await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);
    const hb = await h
      .http()
      .post(`${api}/mobile/devices/heartbeat`)
      .set(s.headers)
      .send({ appVersion: '1.0.0', appBuild: 1 })
      .expect(200);
    expect(hb.body.data.configurationVersion).toBe(v0 + 1);

    // force update with a grace period → still recommended during the grace
    const graced = await h
      .http()
      .patch(`${api}/platform/app-versions/${created.body.data.id}`)
      .set(sa.headers)
      .send({ reason: 'Release management test', forceUpdate: true, gracePeriodHours: 24 })
      .expect(200);
    expect(graced.body.data.configurationVersion).toBe(v0 + 2);
    await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);
    // grace removed → forced: build 1 gets 426, build 2 passes
    await h
      .http()
      .patch(`${api}/platform/app-versions/${created.body.data.id}`)
      .set(sa.headers)
      .send({ reason: 'Release management test', gracePeriodHours: null })
      .expect(200);
    const forced = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(426);
    expect(forced.body.error.details).toMatchObject({ reason: 'BELOW_MINIMUM', minimumSupportedBuild: 2 });
    await h
      .http()
      .get(`${api}/mobile/bootstrap`)
      .set({ ...s.headers, ...ANDROID(2) })
      .expect(200);
    expect(
      await h.owner.platformAuditLog.count({
        where: { entityId: created.body.data.id, action: 'platform.app_version.updated' },
      }),
    ).toBe(2);

    // emergency rollback of the force flag
    await h
      .http()
      .patch(`${api}/platform/app-versions/${created.body.data.id}`)
      .set(sa.headers)
      .send({ reason: 'Release management test', forceUpdate: false })
      .expect(200);
    await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);

    const list = await h.http().get(`${api}/platform/app-versions`).set(sa.headers).expect(200);
    expect(list.body.data).toHaveLength(1);
  });

  it('catalogue validation: duplicate build → DUPLICATE; minimum above latest → VALIDATION_FAILED', async () => {
    const body = {
      platform: 'ios',
      versionName: '1.1.0',
      buildNumber: 7,
      storeUrl: 'https://apps.apple.com/app/id0000000000',
      minimumSupportedBuild: 1,
      reason: 'Release management test',
    };
    await h.http().post(`${api}/platform/app-versions`).set(sa.headers).send(body).expect(200);
    const dup = await h.http().post(`${api}/platform/app-versions`).set(sa.headers).send(body).expect(409);
    expect(dup.body.error.code).toBe('DUPLICATE');
    const bad = await h
      .http()
      .post(`${api}/platform/app-versions`)
      .set(sa.headers)
      .send({ ...body, buildNumber: 8, minimumSupportedBuild: 50 })
      .expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    await h.http().patch(`${api}/platform/app-versions/not-a-uuid`).set(sa.headers).send({}).expect(400);
  });

  it('tenant-scoped maintenance blocks only that tenant (API and login); disable lifts it; audited', async () => {
    const sA = await login(h, A.code);
    const sB = await login(h, B.code);
    const v0 = await configVersion();
    const missingTenant = await h
      .http()
      .post(`${api}/platform/maintenance/enable`)
      .set(sa.headers)
      .send({
        reason: 'Release management test',
        scope: 'TENANT',
        platforms: ['android'],
        message: { en: 'x' },
        startsAt: new Date().toISOString(),
        allowLogin: false,
      })
      .expect(400);
    expect(missingTenant.body.error.code).toBe('VALIDATION_FAILED');

    const w = await h
      .http()
      .post(`${api}/platform/maintenance/enable`)
      .set(sa.headers)
      .send({
        reason: 'Release management test',
        scope: 'TENANT',
        tenantId: A.tenantId,
        platforms: ['android', 'ios', 'web'],
        message: { en: 'Data migration in progress', hi: 'डेटा माइग्रेशन जारी है', mr: 'डेटा स्थलांतर सुरू आहे' },
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 3_600_000).toISOString(),
        allowLogin: false,
      })
      .expect(200);
    expect(w.body.data).toMatchObject({ scope: 'TENANT', tenantId: A.tenantId, active: true, allowLogin: false });
    expect(await configVersion()).toBe(v0 + 1);

    const blocked = await h.http().get(`${api}/mobile/bootstrap`).set(sA.headers).expect(503);
    expect(blocked.body.error).toMatchObject({
      code: 'MAINTENANCE_BLOCKED',
      details: { scope: 'TENANT', message: { en: 'Data migration in progress' } },
    });
    await h.http().get(`${api}/mobile/bootstrap`).set(sB.headers).expect(200);
    const loginA = await h
      .http()
      .post(`${api}/auth/otp/verify`)
      .set(ANDROID())
      .send({ orgCode: A.code, mobile: '9876543210', otp: '123456' })
      .expect(503);
    expect(loginA.body.error.code).toBe('MAINTENANCE_BLOCKED');
    const webA = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set(WEB)
      .send({ orgCode: A.code, identifier: A.adminEmail, password: 'Demo@1234' })
      .expect(503);
    expect(webA.body.error.code).toBe('MAINTENANCE_BLOCKED');
    await webLogin(h, B.code, B.adminEmail);

    const cfgA = await h
      .http()
      .get(`${api}/app-config`)
      .set({ ...ANDROID(1), 'X-Organization-Code': A.code })
      .expect(200);
    expect(cfgA.body.data).toMatchObject({ maintenanceMode: true, message: { en: 'Data migration in progress' } });
    const cfgB = await h
      .http()
      .get(`${api}/app-config`)
      .set({ ...ANDROID(1), 'X-Organization-Code': B.code })
      .expect(200);
    expect(cfgB.body.data.maintenanceMode).toBe(false);

    const list = await h.http().get(`${api}/platform/maintenance`).set(sa.headers).expect(200);
    expect(list.body.data.find((x: { id: string }) => x.id === w.body.data.id)).toMatchObject({ active: true });

    const off = await h
      .http()
      .post(`${api}/platform/maintenance/disable`)
      .set(sa.headers)
      .send({ reason: 'Release management test', id: w.body.data.id })
      .expect(200);
    expect(off.body.data).toMatchObject({ active: false, disabledAt: expect.any(String) });
    await h.http().get(`${api}/mobile/bootstrap`).set(sA.headers).expect(200);
    expect(
      await h.owner.platformAuditLog.count({
        where: {
          entityId: w.body.data.id,
          action: { in: ['platform.maintenance.enabled', 'platform.maintenance.disabled'] },
        },
      }),
    ).toBe(2);
  });

  it('global web maintenance with allowLogin: login works, protected web API blocked; future windows do not block', async () => {
    const future = await h
      .http()
      .post(`${api}/platform/maintenance/enable`)
      .set(sa.headers)
      .send({
        reason: 'Release management test',
        scope: 'GLOBAL',
        platforms: ['android', 'web'],
        message: { en: 'Later' },
        startsAt: new Date(Date.now() + 3_600_000).toISOString(),
        allowLogin: false,
      })
      .expect(200);
    expect(future.body.data.active).toBe(false);
    const s = await login(h, B.code);
    await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);

    await h
      .http()
      .post(`${api}/platform/maintenance/enable`)
      .set(sa.headers)
      .send({
        reason: 'Release management test',
        scope: 'GLOBAL',
        platforms: ['web'],
        message: { en: 'Web console maintenance' },
        startsAt: new Date(Date.now() - 1000).toISOString(),
        allowLogin: true,
      })
      .expect(200);
    const web = await webLogin(h, B.code, B.adminEmail);
    const me = await h.http().get(`${api}/auth/me`).set(web.headers).expect(503);
    expect(me.body.error.details).toMatchObject({ scope: 'GLOBAL', message: { en: 'Web console maintenance' } });
    // mobile is not listed in that window
    await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);
    // platform routes are never under tenant maintenance
    await h.http().get(`${api}/platform/maintenance`).set(sa.headers).expect(200);
  });
});
