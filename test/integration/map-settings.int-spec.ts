import { randomUUID } from 'node:crypto';
import { addDays, dayToDate, startOfDayIn } from '../../src/common/dates.js';
import { FieldMaintenanceJob, TrackingMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { RoadsAdapter, RoadsError } from '../../src/maps/roads-adapter.js';
import { ROUTE_SHARING_TEXT_VERSION } from '../../src/maps/roads.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  type Session,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const key = (name: string) => `AIzaTest-${name}-${'x'.repeat(24)}`;
const reason = 'integration test';

describeDb('Map keys and Google Roads', () => {
  let h: Harness;
  let sa: Awaited<ReturnType<typeof platformLogin>>;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let field: Session;
  let userId: string;
  let day: string;
  const get = (path: string, s: { headers: Record<string, string> }) => h.http().get(`${api}${path}`).set(s.headers);
  const patch = (path: string, body: object, s: { headers: Record<string, string> } = sa) =>
    h
      .http()
      .patch(`${api}${path}`)
      .set(s.headers)
      .send({ reason, ...body });
  const answer = (accepted: boolean, answeredAt?: string) =>
    h
      .http()
      .post(`${api}/mobile/tracking/route-sharing`)
      .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
      .send({ textVersion: ROUTE_SHARING_TEXT_VERSION, accepted, answeredAt });
  const path = async (s = admin) =>
    (await get(`/admin/maps/road-path?userId=${userId}&date=${day}`, s).expect(200)).body.data as {
      status: string;
      simulated: boolean;
      segments: { kind: string; points: { lat: number }[] }[];
    };
  const tenantVersion = async (id = A.tenantId) =>
    (await get(`/platform/tenants/${id}/map-settings`, sa).expect(200)).body.data.version as number;
  const setTenant = async (body: object, id = A.tenantId) =>
    patch(`/platform/tenants/${id}/map-settings`, { version: await tenantVersion(id), ...body });
  const run = () => h.app.get(FieldMaintenanceJob).runTenant(A.tenantId, { only: ['roadPaths'] });
  /** consent moments are moved into the recorded day: the API always stamps them with the present */
  const consentAt = (accepted: boolean, minute: number) =>
    h.owner.routeSharingConsent.create({
      data: {
        tenantId: A.tenantId,
        userId,
        textVersion: ROUTE_SHARING_TEXT_VERSION,
        accepted,
        at: new Date(startOfDayIn(day, 'Asia/Kolkata').getTime() + (600 + minute) * 60_000),
      },
    });
  const reset = async () => {
    await h.owner.routeSharingConsent.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.roadPath.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.roadUsageDaily.deleteMany({ where: { tenantId: A.tenantId } });
  };

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    A = await seedTestTenant(h, 'MAPA');
    B = await seedTestTenant(h, 'MAPB');
    admin = await webLogin(h, A.code, A.adminEmail);
    adminB = await webLogin(h, B.code, B.adminEmail);
    field = await login(h, A.code);
    userId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543210' } })).id;
    day = addDays(new Date().toISOString().slice(0, 10), -3);
    const t0 = startOfDayIn(day, 'Asia/Kolkata').getTime() + 600 * 60_000;
    for (let i = 0; i < 20; i++)
      await h.owner.locationSample.create({
        data: {
          tenantId: A.tenantId,
          userId,
          recordedAt: new Date(t0 + i * 60_000),
          recordedOn: dayToDate(day),
          lat: 20 + i * 0.001,
          lng: 73.79,
          accuracyM: 5,
        },
      });
  });
  afterAll(async () => h?.close());
  afterEach(() => vi.restoreAllMocks());

  it('no key anywhere: no map, Roads cannot be switched on', async () => {
    expect((await get('/admin/maps/config', admin).expect(200)).body.data).toMatchObject({
      provider: 'NONE',
      webKey: null,
    });
    const r = await (await setTenant({ roadsEnabled: true })).body;
    expect(JSON.stringify(r)).toContain('KEY_REQUIRED');
    expect((await path()).status).toBe('UNAVAILABLE');
  });

  it('one default for all, an own key for one organization, and neither answer says whose key it is', async () => {
    const v = (await get('/platform/map-settings', sa).expect(200)).body.data.version as number;
    const r = await patch('/platform/map-settings', { version: v, webKey: key('WEBD'), roadsKey: key('ROAD') }).expect(
      200,
    );
    expect(r.body.data.webKey).toEqual({ set: true, last4: 'xxxx', readable: true });
    await (
      await setTenant({ webKey: key('OWNB') }, B.tenantId)
    ).body;
    const a = (await get('/admin/maps/config', admin).expect(200)).body.data;
    const b = (await get('/admin/maps/config', adminB).expect(200)).body.data;
    expect(a).toEqual({ provider: 'GOOGLE', webKey: key('WEBD'), region: 'IN' });
    expect(b).toEqual({ provider: 'GOOGLE', webKey: key('OWNB'), region: 'IN' });
    const seen = (await get(`/platform/tenants/${B.tenantId}/map-settings`, sa).expect(200)).body.data;
    expect(seen).toMatchObject({ webKeySource: 'OWN', roadsKeySource: 'DEFAULT', roadsEnabled: false });
  });

  it('no key in clear in the database, the audit logs or a Super Admin answer', async () => {
    const rows = JSON.stringify([
      await h.owner.platformSetting.findMany(),
      await h.owner.tenantMapSettings.findMany(),
      await h.owner.platformAuditLog.findMany({ where: { entity: 'map_settings' } }),
      await h.owner.auditLog.findMany({ where: { tenantId: { in: [A.tenantId, B.tenantId] } } }),
      (await get('/platform/map-settings', sa)).body,
      (await get(`/platform/tenants/${B.tenantId}/map-settings`, sa)).body,
    ]);
    expect(rows).toContain('xxxx');
    expect(rows).not.toContain('AIzaTest');
  });

  it('refuses the same key for browser and server, a stale version, viewers, organizations and phones', async () => {
    const v = await tenantVersion();
    await patch(`/platform/tenants/${A.tenantId}/map-settings`, { version: v, webKey: key('ROAD') }).expect(400);
    await patch(`/platform/tenants/${A.tenantId}/map-settings`, { version: v + 7, roadsDailyLimit: 5 }).expect(409);
    const viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
    await patch('/platform/map-settings', { version: 1, region: 'IN' }, viewer).expect(403);
    expect([401, 403]).toContain((await get('/platform/map-settings', admin)).status);
    expect((await get('/admin/maps/config', field)).status).toBe(403);
    expect((await h.http().get(`${api}/admin/maps/config`).set({ 'X-App-Platform': 'web' })).status).toBe(401);
  });

  it('nothing goes out before the employee agreed; the phone sees that there is something to answer', async () => {
    await (
      await setTenant({ roadsEnabled: true })
    ).body;
    const state = (await get('/mobile/tracking/route-sharing', field).expect(200)).body.data;
    expect(state).toMatchObject({ available: true, accepted: null });
    expect((await path()).status).toBe('UNAVAILABLE');
    await answer(true).expect(200);
    // agreed today: the points of three days ago stay here
    expect((await path()).status).toBe('UNAVAILABLE');
    expect(await h.owner.roadPath.count({ where: { tenantId: A.tenantId } })).toBe(0);
  });

  it('sends exactly the coordinates recorded after the agreement, and shows the rest as recorded', async () => {
    await reset();
    await consentAt(true, 10);
    const snap = vi.spyOn(h.app.get(RoadsAdapter), 'snap');
    expect((await path()).status).toBe('PENDING');
    expect(await run()).toMatchObject({ roadsReady: 1, roadsRequests: 1 });
    expect(snap).toHaveBeenCalledTimes(1);
    const [points, usedKey] = snap.mock.calls[0]!;
    expect(points).toEqual(Array.from({ length: 10 }, (_, i) => ({ lat: 20 + (i + 10) * 0.001, lng: 73.79 })));
    expect(usedKey).toBe(key('ROAD'));
    const p = await path();
    expect(p).toMatchObject({ status: 'READY', simulated: true });
    expect(p.segments.map((s) => s.kind)).toEqual(['RECORDED', 'ROAD']);
    await path();
    expect(await run()).toMatchObject({ roadsRequests: 0 }); // stored: opening it again costs nothing
  });

  it('a withdrawal deletes the lines and stops a run that has already begun', async () => {
    await answer(false).expect(200);
    expect(await h.owner.roadPath.count({ where: { tenantId: A.tenantId } })).toBe(0);
    expect((await path()).status).toBe('UNAVAILABLE');
    await reset();
    await consentAt(true, 0);
    await path();
    vi.spyOn(h.app.get(RoadsAdapter), 'snap').mockImplementation(async (pts) => {
      await answer(false).expect(200);
      return pts.map((p, originalIndex) => ({ ...p, originalIndex }));
    });
    await run();
    expect(await h.owner.roadPath.count({ where: { tenantId: A.tenantId } })).toBe(0);
  });

  it('a no counts from the phone’s moment, a yes from its receipt, and the log never says which it was', async () => {
    await reset();
    const early = new Date(Date.now() - 3 * 3_600_000).toISOString();
    await answer(true, early).expect(200);
    await answer(false, early).expect(200);
    const rows = await h.owner.routeSharingConsent.findMany({
      where: { tenantId: A.tenantId },
      orderBy: { receivedAt: 'asc' },
    });
    expect(rows.map((r) => r.accepted)).toEqual([true, false]);
    expect(rows[0]!.at.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(rows[1]!.at.toISOString()).toBe(early);
    const log = await h.owner.auditLog.findMany({
      where: { tenantId: A.tenantId, action: 'tracking.route_sharing_answered' },
    });
    expect(log.length).toBeGreaterThan(1);
    expect(JSON.stringify(log)).not.toMatch(/accepted|declined/);
  });

  it('late points make a finished day new once; removing the key stops what is queued', async () => {
    await reset();
    await consentAt(true, 0);
    await path();
    await run();
    expect((await path()).status).toBe('READY');
    const last = await h.owner.locationSample.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId },
      orderBy: { recordedAt: 'desc' },
    });
    await h.owner.locationSample.create({
      data: {
        tenantId: A.tenantId,
        userId,
        recordedAt: new Date(last.recordedAt.getTime() + 60_000),
        recordedOn: last.recordedOn,
        lat: last.lat + 0.001,
        lng: last.lng,
        accuracyM: 5,
      },
    });
    expect((await path()).status).toBe('PENDING');
    expect((await path()).status).toBe('PENDING');
    expect(await h.owner.roadPath.count({ where: { tenantId: A.tenantId } })).toBe(1);
    const v = (await get('/platform/map-settings', sa).expect(200)).body.data.version as number;
    await patch('/platform/map-settings', { version: v, roadsKey: null }).expect(200);
    const snap = vi.spyOn(h.app.get(RoadsAdapter), 'snap');
    await run();
    expect(snap).not.toHaveBeenCalled();
    expect(await h.owner.roadPath.count({ where: { tenantId: A.tenantId } })).toBe(0);
    await patch('/platform/map-settings', { version: v + 1, roadsKey: key('ROAD') }).expect(200);
  });

  it('two runs at the same moment pay once and keep the limit; a dead run leaves its day to the next', async () => {
    await reset();
    await consentAt(true, 0);
    await path();
    const snap = vi.spyOn(h.app.get(RoadsAdapter), 'snap');
    const both = await Promise.all([run(), run(), run()]);
    expect(snap).toHaveBeenCalledTimes(1);
    expect(both.reduce((a, r) => a + r.roadsReady!, 0)).toBe(1);
    // two people wait, one request is left: only one of them is sent
    const other = await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, id: { not: userId } } });
    const pts = await h.owner.locationSample.findMany({ where: { tenantId: A.tenantId, userId } });
    await h.owner.locationSample.createMany({
      data: pts.map(({ recordedAt, recordedOn, lat, lng }) => ({
        tenantId: A.tenantId,
        userId: other.id,
        recordedAt,
        recordedOn,
        lat,
        lng,
        accuracyM: 5,
      })),
    });
    const c = await h.owner.routeSharingConsent.findFirstOrThrow({ where: { tenantId: A.tenantId } });
    await h.owner.routeSharingConsent.create({
      data: { tenantId: A.tenantId, userId: other.id, textVersion: c.textVersion, accepted: true, at: c.at },
    });
    await h.owner.roadPath.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.roadUsageDaily.deleteMany({ where: { tenantId: A.tenantId } });
    for (const u of [userId, other.id])
      await h.owner.roadPath.create({
        data: { tenantId: A.tenantId, userId: u, date: dayToDate(day), inputHash: 'x' },
      });
    await (
      await setTenant({ roadsDailyLimit: 1 })
    ).body;
    snap.mockClear();
    await Promise.all([run(), run()]);
    expect(snap).toHaveBeenCalledTimes(1);
    expect((await h.owner.roadUsageDaily.findFirstOrThrow({ where: { tenantId: A.tenantId } })).requests).toBe(1);
    expect(await h.owner.roadPath.count({ where: { tenantId: A.tenantId, status: 'LIMIT' } })).toBe(1);
    await setTenant({ roadsDailyLimit: null });
    // taken 16 minutes ago by a run that never came back
    await reset();
    await consentAt(true, 0);
    await path();
    const mark = (min: number) =>
      h.owner.roadPath.updateMany({
        where: { tenantId: A.tenantId },
        data: { claimedAt: new Date(Date.now() - min * 60_000) },
      });
    await mark(5);
    expect(await run()).toMatchObject({ roadsRequests: 0 });
    await mark(16);
    expect(await run()).toMatchObject({ roadsReady: 1 });
  });

  it.each(['KEY_REFUSED', 'QUOTA'] as const)(
    '%s: everything waits, the Super Admin sees it, a change tries again',
    async (code) => {
      await reset();
      await consentAt(true, 0);
      await path();
      const snap = vi.spyOn(h.app.get(RoadsAdapter), 'snap').mockRejectedValue(new RoadsError(code));
      const seen = async () =>
        (await get(`/platform/tenants/${A.tenantId}/map-settings`, sa).expect(200)).body.data as {
          version: number;
          roadsProblem: string | null;
        };
      const version = (await seen()).version;
      expect(await run()).toMatchObject({ roadsStopped: 1, roadsFailed: 0 });
      expect((await path()).status).toBe('PENDING');
      expect(await seen()).toMatchObject({ roadsProblem: code, version });
      await run();
      expect(snap).toHaveBeenCalledTimes(1);
      await setTenant({ roadsDailyLimit: null });
      expect((await seen()).roadsProblem).toBeNull();
      snap.mockRestore();
      expect(await run()).toMatchObject({ roadsReady: 1 });
    },
  );

  it('keeps the daily limit, and points Google cannot read are not sent again', async () => {
    await reset();
    await consentAt(true, 0);
    await (
      await setTenant({ roadsDailyLimit: 1 })
    ).body;
    await path();
    vi.spyOn(h.app.get(RoadsAdapter), 'snap').mockRejectedValue(new RoadsError('BAD_POINTS'));
    expect(await run()).toMatchObject({ roadsFailed: 1 });
    expect(await path()).toEqual({ status: 'FAILED', segments: [], simulated: false });
    await h.owner.roadPath.updateMany({
      where: { tenantId: A.tenantId },
      data: { requestedAt: new Date(Date.now() - 2 * 3_600_000) },
    });
    expect((await path()).status).toBe('FAILED');
    await h.owner.roadPath.deleteMany({ where: { tenantId: A.tenantId } });
    await path();
    expect(await run()).toMatchObject({ roadsLimited: 1, roadsRequests: 0 });
    expect((await path()).status).toBe('LIMIT');
  });

  it('another organization sees nothing; Google’s 30 days are kept; switching off deletes the lines', async () => {
    await get(`/admin/maps/road-path?userId=${userId}&date=${day}`, adminB).expect(404);
    const row = { tenantId: A.tenantId, userId, date: dayToDate(day), status: 'READY', inputHash: 'h' };
    await h.owner.roadPath.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.roadPath.create({ data: { ...row, computedAt: new Date(Date.now() - 30 * 86_400_000) } });
    await h.app.get(TrackingMaintenanceJob).runTenant(A.tenantId, { only: ['roadPathsPurge'] });
    expect(await h.owner.roadPath.count({ where: { tenantId: A.tenantId } })).toBe(0);
    await h.owner.roadPath.create({ data: { ...row, computedAt: new Date() } });
    await (
      await setTenant({ roadsEnabled: false })
    ).body;
    expect(await h.owner.roadPath.count({ where: { tenantId: A.tenantId } })).toBe(0);
    expect((await path()).status).toBe('UNAVAILABLE');
    await answer(true).expect(409);
  });
});
