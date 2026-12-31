import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io } from 'socket.io-client';
import { addDays, dateToDay, localTimeIn } from '../../src/common/dates.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { FieldMaintenanceJob, TrackingMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { localParts } from '../../src/tracking/tracking-policy.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const TZ = 'Asia/Kolkata';
const LAT = 19.9976;
const LNG = 73.7899;
type Dropped = Record<string, number>;
type BatchRes = {
  received: number;
  stored: number;
  dropped: Dropped;
  geofenceEvents: number;
  active: boolean;
  inactiveReason: string | null;
};
type Cfg = {
  consent: { disclosureVersion: string; policyHash: string; accepted: boolean; required: boolean };
  active: boolean;
  inactiveReason: string | null;
};

describeDb('Phase 9 module 5 — GPS tracking (§5 / §11.5)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let fieldB: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;

  const send = (path: string, body: object, s: WebSession | Session, key = randomUUID()) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const sample = (min: number, extra: Record<string, unknown> = {}) => ({
    recordedAt: ago(min),
    lat: LAT,
    lng: LNG,
    accuracyM: 10,
    ...extra,
  });
  const batch = async (samples: object[], s: Session = field, batchId = randomUUID()) =>
    (
      await send(
        '/mobile/tracking/batches',
        { batchId, deviceTime: new Date().toISOString(), samples },
        s,
        batchId,
      ).expect(200)
    ).body.data as BatchRes;
  const samplesOf = (tenantId: string) => h.owner.locationSample.count({ where: { tenantId } });
  const setGps = async (tenantId: string, gps: Record<string, unknown>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Prisma.InputJsonObject>;
    await h.owner.tenant.update({
      where: { id: tenantId },
      data: {
        policyDefaults: { ...pd, gps: { ...(pd.gps ?? {}), ...(gps as Prisma.InputJsonObject) } },
        configVersion: { increment: 1 },
      },
    });
  };
  const config = async (s: Session = field) => (await get('/mobile/tracking/config', s).expect(200)).body.data as Cfg;
  const consent = async (s: Session = field) => {
    const c = (await config(s)).consent;
    return (
      await send(
        '/mobile/tracking/consent',
        { disclosureVersion: c.disclosureVersion, policyHash: c.policyHash },
        s,
      ).expect(200)
    ).body.data as Cfg['consent'];
  };
  const openDay = async (userId: string, tenantId: string, fromMinAgo: number, toMinAgo: number | null) =>
    h.owner.attendanceDay.updateMany({
      where: {
        tenantId,
        userId,
        deletedAt: null,
        checkInAt: { not: null },
        date: { gte: new Date(`${A.today}T00:00:00Z`) },
      },
      data: {
        checkInAt: new Date(Date.now() - fromMinAgo * 60_000),
        checkOutAt: toMinAgo === null ? null : new Date(Date.now() - toMinAgo * 60_000),
      },
    });

  beforeAll(async () => {
    // the positions of this file are "minutes ago": it is noon, so all of them lie in one day of the organization
    // whenever the file runs (shortly after midnight the older ones belonged to yesterday)
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(localTimeIn(localParts(new Date(), TZ).day, '12:00', TZ));
    h = await createHarness();
    A = await seedTestTenant(h, 'P9T');
    B = await seedTestTenant(h, 'P9U');
    field = await login(h, A.code);
    fieldB = await login(h, B.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    // tracking all day, every day (the M.2 #22 block narrows it), 5-minute interval
    for (const t of [A.tenantId, B.tenantId])
      await setGps(t, {
        trackingDays: 'ALL_DAYS',
        trackingStart: '00:00',
        trackingEnd: '23:59',
        workWindowOnly: true,
        periodicMinutes: 5,
      });
  });
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('consent: config says why tracking is off; batch refused until the current version + policy hash are accepted', async () => {
    const c = await config();
    expect(c.consent).toMatchObject({ required: true, accepted: false });
    expect(c.consent.policyHash).toMatch(/^[0-9a-f]{16}$/);
    expect(c).toMatchObject({ active: false, inactiveReason: 'CONSENT_REQUIRED' });
    const r = await send(
      '/mobile/tracking/batches',
      { batchId: randomUUID(), deviceTime: new Date().toISOString(), samples: [sample(1)] },
      field,
    ).expect(403);
    expect(r.body.error).toMatchObject({ code: 'CONSENT_REQUIRED', details: { policyHash: c.consent.policyHash } });
    const stale = await send(
      '/mobile/tracking/consent',
      { disclosureVersion: c.consent.disclosureVersion, policyHash: 'deadbeefdeadbeef' },
      field,
    ).expect(400);
    expect(stale.body.error.details[0]).toMatchObject({ path: 'policyHash', code: 'STALE_VERSION' });
    expect(await consent()).toMatchObject({ accepted: true });
    expect((await config()).inactiveReason).toBe('NOT_CHECKED_IN');
    // a policy change the employee is told about requires a new acceptance
    await setGps(A.tenantId, { periodicMinutes: 10 });
    expect((await config()).consent.accepted).toBe(false);
    expect(await consent()).toMatchObject({ accepted: true });
    expect(await h.owner.locationDisclosureAcceptance.count({ where: { tenantId: A.tenantId } })).toBe(2);
    expect(await h.owner.auditLog.count({ where: { tenantId: A.tenantId, action: 'tracking.consent_accepted' } })).toBe(
      2,
    );
    // bootstrap carries the same config
    const boot = (await get('/mobile/bootstrap', field).expect(200)).body.data;
    expect(boot.tracking).toMatchObject({ mode: 'PERIODIC', consent: { accepted: true } });
  });

  describe('M.2-#22 Location data is never stored outside the work window', () => {
    it('before check-in, after check-out, outside hours, on a non-tracking day, mode DISABLED — nothing is written', async () => {
      const before = await samplesOf(A.tenantId);
      // not checked in at all
      const r0 = await batch([sample(5), sample(4)]);
      expect(r0).toMatchObject({ stored: 0, dropped: { outsideWorkWindow: 2 } });
      // checked in 3 h ago (push), samples from before the check-in
      const [ci] = (
        await send(
          '/mobile/sync/push',
          {
            operations: [
              syncOp({
                entity: 'attendance',
                op: 'CREATE',
                payload: { date: A.today, checkInLat: LAT, checkInLng: LNG },
                clientTime: new Date().toISOString(),
              }),
            ],
          },
          field,
        ).expect(200)
      ).body.data.results as { status: string }[];
      expect(ci!.status).toBe('ACCEPTED');
      await openDay(A.userId, A.tenantId, 180, null);
      expect((await batch([sample(200), sample(190)])).dropped.outsideWorkWindow).toBe(2);
      // checked out an hour ago: samples after the check-out
      await openDay(A.userId, A.tenantId, 180, 60);
      expect((await batch([sample(30), sample(20)])).dropped.outsideWorkWindow).toBe(2);
      await openDay(A.userId, A.tenantId, 180, null);
      // outside the tracking hours (a one-hour window starting two hours from now)
      const s = localParts(new Date(Date.now() + 120 * 60_000), TZ).hhmm;
      const e = localParts(new Date(Date.now() + 180 * 60_000), TZ).hhmm;
      await setGps(A.tenantId, { trackingStart: s, trackingEnd: e });
      await consent();
      expect((await batch([sample(10)])).dropped.outsideWorkWindow).toBe(1);
      await setGps(A.tenantId, { trackingStart: '00:00', trackingEnd: '23:59' });
      // a non-tracking day: last Sunday's open attendance with trackingDays MON_SAT
      let sun = addDays(A.today, -1);
      while (new Date(`${sun}T00:00:00Z`).getUTCDay() !== 0) sun = addDays(sun, -1);
      const sunNoon = new Date(`${sun}T06:30:00Z`); // 12:00 IST
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: A.userId,
          date: new Date(`${sun}T00:00:00Z`),
          checkInAt: new Date(sunNoon.getTime() - 3_600_000),
          checkOutAt: new Date(sunNoon.getTime() + 3_600_000),
          source: 'SYNC',
        },
      });
      await setGps(A.tenantId, { trackingDays: 'MON_SAT' });
      await consent();
      expect(
        (await batch([{ recordedAt: sunNoon.toISOString(), lat: LAT, lng: LNG, accuracyM: 10 }])).dropped
          .outsideWorkWindow,
      ).toBe(1);
      await setGps(A.tenantId, { trackingDays: 'ALL_DAYS' });
      await consent();
      // mode DISABLED: no consent needed, nothing stored
      await setGps(A.tenantId, { mode: 'DISABLED' });
      const off = await batch([sample(10), sample(9)]);
      expect(off).toMatchObject({
        stored: 0,
        dropped: { modeDisabled: 2 },
        active: false,
        inactiveReason: 'MODE_DISABLED',
      });
      // CHECKIN_ONLY accepts only check-in / check-out / visit samples
      await setGps(A.tenantId, { mode: 'CHECKIN_ONLY' });
      await consent();
      expect((await batch([sample(8)])).dropped.modeDisabled).toBe(1);
      await setGps(A.tenantId, { mode: 'PERIODIC' });
      await consent();
      // the table row count never moved
      expect(await samplesOf(A.tenantId)).toBe(before);
    });
  });

  it('ingest: stored inside the window, duplicates, idempotent batch, accuracy, future, mock FLAG / BLOCK, latest', async () => {
    const id = randomUUID();
    const s40 = sample(40);
    const body = {
      batchId: id,
      deviceTime: new Date().toISOString(),
      samples: [sample(50), s40, s40, sample(30, { accuracyM: 120 }), sample(25, { accuracyM: 900 }), sample(-30)],
    };
    const r = (await send('/mobile/tracking/batches', body, field, id).expect(200)).body.data as BatchRes;
    expect(r).toMatchObject({ received: 6, stored: 3, active: true, inactiveReason: null });
    expect(r.dropped).toMatchObject({ duplicate: 1, inaccurate: 1, future: 1 });
    // the same batch again → the first result (Idempotency-Key = batchId); same samples in a new batch → duplicates
    const again = (await send('/mobile/tracking/batches', body, field, id).expect(200)).body.data as BatchRes;
    expect(again).toEqual(r);
    const dup = await batch(body.samples.slice(0, 2));
    expect(dup).toMatchObject({ stored: 0, dropped: { duplicate: 2 } });
    const low = await h.owner.locationSample.findMany({ where: { userId: A.userId }, orderBy: { recordedAt: 'asc' } });
    expect(low.map((x) => x.lowAccuracy)).toEqual([false, false, true]);
    // phone clock 10 min fast: the server corrects the times
    const skewed = await send(
      '/mobile/tracking/batches',
      {
        batchId: randomUUID(),
        deviceTime: new Date(Date.now() + 10 * 60_000).toISOString(),
        samples: [{ ...sample(-9) }],
      },
      field,
    ).expect(200);
    expect(skewed.body.data).toMatchObject({ stored: 1, dropped: { future: 0 } });
    // mock FLAG → stored with is_mock + one alert episode (manager notified); BLOCK → dropped
    expect((await batch([sample(15, { isMock: true }), sample(14, { isMock: true })])).stored).toBe(2);
    await setGps(A.tenantId, { mockLocationAction: 'BLOCK' });
    await consent();
    expect((await batch([sample(13, { isMock: true })])).dropped.mockBlocked).toBe(1);
    await setGps(A.tenantId, { mockLocationAction: 'FLAG' });
    await consent();
    const alerts = await h.owner.trackingAlert.findMany({ where: { tenantId: A.tenantId, kind: 'MOCK_LOCATION' } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.details).toMatchObject({ count: 2 }); // one per batch with mock samples
    expect(
      await h.owner.outboxEvent.count({
        where: { tenantId: A.tenantId, payload: { path: ['templateKey'], equals: 'tracking.mock_location' } },
      }),
    ).toBe(1);
    const latest = await h.owner.locationLatest.findUniqueOrThrow({ where: { userId: A.userId } });
    expect(latest.recordedAt.getTime()).toBeGreaterThan(Date.now() - 12 * 60_000);
  });

  it('geofence ENTER / EXIT and partitions by month', async () => {
    await h.owner.geofence.create({
      data: {
        tenantId: A.tenantId,
        code: 'GF-DEPOT',
        name: 'Depot',
        shape: 'CIRCLE',
        centerLat: 20.05,
        centerLng: 73.85,
        radiusM: 200,
        minLat: 20.048,
        maxLat: 20.052,
        minLng: 73.848,
        maxLng: 73.852,
      },
    });
    // review M7: an older queued batch (before the latest position) never moves the geofence state
    const old = await batch([sample(7, { lat: 20.0501, lng: 73.8501 }), sample(6, { lat: 20.06, lng: 73.85 })]);
    expect(old).toMatchObject({ stored: 2, geofenceEvents: 0 });
    const r = await batch([
      sample(0.9, { lat: 20.04, lng: 73.85 }),
      sample(0.8, { lat: 20.0501, lng: 73.8501 }),
      sample(0.7, { lat: 20.0502, lng: 73.85 }),
      sample(0.6, { lat: 20.06, lng: 73.85 }),
    ]);
    expect(r.geofenceEvents).toBe(2);
    const ev = await h.owner.geofenceEvent.findMany({ where: { userId: A.userId }, orderBy: { at: 'asc' } });
    expect(ev.map((e) => `${e.kind}:${e.name}`)).toEqual(['ENTER:Depot', 'EXIT:Depot']);
    // monthly partitions: rows land in the partition of their month
    const parts = await h.owner.$queryRaw<{ p: string }[]>`
      SELECT DISTINCT tableoid::regclass::text AS p FROM location_samples WHERE tenant_id = ${A.tenantId}::uuid`;
    expect(parts.every((x) => /^location_samples_p\d{6}$/.test(x.p))).toBe(true);
    const n = await h.owner.$queryRaw<{ n: number }[]>`SELECT ensure_location_partitions(CURRENT_DATE, 3) AS n`;
    expect(n[0]!.n).toBeLessThanOrEqual(1);
  });

  it('reads: live, timeline, distance, geofence events, alerts, compliance — each read audited; scope and isolation', async () => {
    const live = (await get('/admin/tracking/live', mgr).expect(200)).body.data as {
      userId: string;
      status: string;
      attendanceState: string;
    }[];
    expect(live.find((x) => x.userId === A.userId)).toMatchObject({
      status: 'LIVE',
      attendanceState: 'CHECKED_IN',
      notTrackingReason: null,
    });
    const tl = (await get(`/admin/tracking/timeline?userId=${A.userId}&date=${A.today}`, mgr).expect(200)).body.data;
    expect(tl.rawCount).toBeGreaterThanOrEqual(10);
    expect(tl.filteredCount).toBeLessThan(tl.rawCount); // mock + low accuracy removed
    expect(tl.distanceKm).toBeGreaterThan(1);
    expect(tl.geofenceEvents.map((e: { kind: string }) => e.kind)).toEqual(['ENTER', 'EXIT']);
    const dist = (
      await get(`/admin/tracking/distance?userId=${A.userId}&from=${addDays(A.today, -1)}&to=${A.today}`, mgr).expect(
        200,
      )
    ).body.data;
    expect(dist).toHaveLength(2);
    expect(dist[1]).toMatchObject({ date: A.today, source: 'LIVE' });
    expect((await get('/admin/tracking/geofence-events', mgr).expect(200)).body.data).toHaveLength(2);
    const al = (await get('/admin/tracking/alerts?kind=MOCK_LOCATION', mgr).expect(200)).body.data;
    expect(al[0]).toMatchObject({ userId: A.userId, kind: 'MOCK_LOCATION', open: true });
    const comp = (await get('/admin/tracking/compliance', admin).expect(200)).body.data as {
      userId: string;
      consent: string;
      mockCount: number;
    }[];
    expect(comp.find((c) => c.userId === A.userId)).toMatchObject({ consent: 'ACCEPTED', mockCount: 2 });
    const audit = (await get('/admin/tracking/access-audit', admin).expect(200)).body.data as { kind: string }[];
    expect(new Set(audit.map((a) => a.kind))).toEqual(
      new Set(['LIVE_VIEW', 'TIMELINE_VIEW', 'DISTANCE_VIEW', 'DAY_DETAIL']),
    );
    await get('/admin/tracking/access-audit', mgr).expect(403);
    // other organization: nothing of A
    expect(
      ((await get('/admin/tracking/live', adminB).expect(200)).body.data as { userId: string }[]).some(
        (x) => x.userId === A.userId,
      ),
    ).toBe(false);
    await get(`/admin/tracking/timeline?userId=${A.userId}&date=${A.today}`, adminB).expect(404);
    // channel: the phone cannot use the web reads; the web cannot post batches
    await get('/admin/tracking/live', field).expect(403);
    await send(
      '/mobile/tracking/batches',
      { batchId: randomUUID(), deviceTime: new Date().toISOString(), samples: [sample(1)] },
      mgr,
    ).expect(403);
  });

  it('the answer to a batch was lost: the phone sends it again with its new clock and gets the first answer', async () => {
    const id = randomUUID();
    const post = (body: object) => send('/mobile/tracking/batches', { batchId: id, ...body }, field, id);
    const samples = [sample(12.5), sample(12.4)];
    const meta = { provider: 'expo', droppedOnDevice: 3 };
    const first = await post({ deviceTime: ago(5), samples, meta }).expect(200);
    expect(first.body.data).toMatchObject({ received: 2, stored: 2 });
    const stored = await samplesOf(A.tenantId);
    const again = await post({ deviceTime: ago(0), samples, meta }).expect(200);
    expect(again.body.data).toEqual(first.body.data);
    expect(again.headers['idempotent-replayed']).toBe('true');
    // other samples or another count under the same id: not the same batch
    for (const other of [
      { samples: [samples[0], sample(12.3)], meta },
      { samples, meta: { ...meta, droppedOnDevice: 4 } },
    ]) {
      const r = await post({ deviceTime: ago(0), ...other }).expect(409);
      expect(r.body.error.code).toBe('CONFLICT');
    }
    expect(await samplesOf(A.tenantId)).toBe(stored);
    expect(await h.owner.trackingBatchReceipt.findMany({ where: { batchId: id } })).toMatchObject([
      { received: 2, stored: 2, droppedOnDevice: 3 },
    ]);
  });

  it('jobs: offline episode → manager, closed by the next sample; summaries; retention purge', async () => {
    const job = h.app.get(FieldMaintenanceJob);
    const hhmm = localParts(new Date(), TZ).hhmm;
    // last sample 2 h ago → OFFLINE (gps.offlineAlertMinutes 30)
    await h.owner.locationLatest.update({
      where: { userId: A.userId },
      data: { recordedAt: new Date(Date.now() - 120 * 60_000) },
    });
    expect((await job.runTenant(A.tenantId, { only: ['offlineAlerts'], day: A.today, hhmm })).offline).toBe(1);
    expect((await job.runTenant(A.tenantId, { only: ['offlineAlerts'], day: A.today, hhmm })).offline).toBe(0);
    expect(
      await h.owner.outboxEvent.count({
        where: { tenantId: A.tenantId, payload: { path: ['templateKey'], equals: 'tracking.offline' } },
      }),
    ).toBe(1);
    const live = (await get('/admin/tracking/live', mgr).expect(200)).body.data as {
      userId: string;
      status: string;
      notTrackingReason: string | null;
    }[];
    expect(live.find((x) => x.userId === A.userId)).toMatchObject({ status: 'OFFLINE', notTrackingReason: 'OFFLINE' });
    await batch([sample(0.5)]);
    expect(await h.owner.trackingAlert.count({ where: { userId: A.userId, kind: 'OFFLINE', endedAt: null } })).toBe(0);
    // Phase 11: positions recorded before the episode began and uploaded late leave it open (they used to end it, with an
    // end before its start); one recorded after its start ends it
    const started = new Date(Date.now() - 5 * 60_000);
    const alert = await h.owner.trackingAlert.create({
      data: { tenantId: A.tenantId, userId: A.userId, kind: 'GPS_OFF', startedAt: started },
    });
    expect(await batch([sample(9), sample(8)])).toMatchObject({ stored: 2 });
    expect(await h.owner.trackingAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ endedAt: null });
    const after = sample(0.2);
    expect(await batch([after])).toMatchObject({ stored: 1 });
    expect(await h.owner.trackingAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({
      endedAt: new Date(after.recordedAt),
    });
    // summaries of "yesterday" = today when run for tomorrow. A day marked (user, day) dirty by a late upload (review M9)
    // is summarized by the same run, one summary each, and its mark cleared; with the clock at noon there is none here
    const lateDays = await h.owner.locationSummaryDirty.findMany({ where: { tenantId: A.tenantId } });
    expect(lateDays.every((d) => d.userId === A.userId && dateToDay(d.date) < A.today)).toBe(true);
    const maint = h.app.get(TrackingMaintenanceJob);
    const m = await maint.runTenant(A.tenantId, { only: ['summaries'], day: addDays(A.today, 1) });
    expect(m.summaries).toBe(1 + lateDays.length);
    expect(await h.owner.locationSummaryDirty.count({ where: { tenantId: A.tenantId } })).toBe(0);
    const dist = (
      await get(`/admin/tracking/distance?userId=${A.userId}&from=${A.today}&to=${A.today}`, mgr).expect(200)
    ).body.data;
    expect(dist[0]).toMatchObject({ source: 'SUMMARY' });
    // retention: a 100-day-old sample is purged (gps.rawRetentionDays 90)
    const old = addDays(A.today, -100);
    await h.owner.$executeRaw`INSERT INTO location_samples (tenant_id, user_id, recorded_at, recorded_on, lat, lng)
      VALUES (${A.tenantId}::uuid, ${A.userId}::uuid, ${new Date(`${old}T06:00:00Z`)}, ${old}::date, ${LAT}, ${LNG})`;
    const ret = await maint.runTenant(A.tenantId, { only: ['retention'], day: A.today });
    expect(ret.purgedSamples).toBe(1);
    expect(
      await h.owner.locationSample.count({ where: { tenantId: A.tenantId, recordedOn: new Date(`${old}T00:00:00Z`) } }),
    ).toBe(0);
  });

  it('timeline: why positions are left out, and the accuracy limit that was applied when they arrived', async () => {
    await setGps(A.tenantId, {
      trackingDays: 'ALL_DAYS',
      trackingStart: '00:00',
      trackingEnd: '23:59',
      mockLocationAction: 'FLAG',
      accuracyThresholdM: 50,
    });
    await consent();
    const worked = async (back: number) => {
      const day = addDays(A.today, -back);
      const at = (hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
      const date = new Date(`${day}T00:00:00Z`);
      await h.owner.attendanceDay.deleteMany({ where: { tenantId: A.tenantId, userId: A.userId, date } });
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: A.userId,
          date,
          checkInAt: at('09:00'),
          checkOutAt: at('18:00'),
          source: 'SYNC',
        },
      });
      /** `n`-th step of a walk of 111 m every 5 minutes from 10:00 */
      const step = (n: number, extra: object = {}) => ({
        recordedAt: new Date(at('10:00').getTime() + n * 300_000).toISOString(),
        lat: LAT + n * 0.001,
        lng: LNG,
        accuracyM: 10,
        ...extra,
      });
      const seen = async () => {
        const t = (await get(`/admin/tracking/timeline?userId=${A.userId}&date=${day}`, mgr).expect(200)).body.data;
        expect(t.rawCount).toBe(t.filteredCount + t.dropped.lowAccuracy + t.dropped.mock + t.dropped.jump);
        return t as { rawCount: number; filteredCount: number; dropped: object; accuracyLimitM: number | null };
      };
      return { step, seen };
    };
    const far = { lat: LAT + 2 };
    for (const [k, [extra, dropped]] of (
      [
        [{ accuracyM: 51 }, { lowAccuracy: 1, mock: 0, jump: 0 }],
        [{ isMock: true }, { lowAccuracy: 0, mock: 1, jump: 0 }],
        [far, { lowAccuracy: 0, mock: 0, jump: 1 }],
      ] as const
    ).entries()) {
      const d = await worked(20 + k);
      await batch([...[0, 1, 2, 4, 5].map((n) => d.step(n)), d.step(3, extra)]);
      expect(await d.seen()).toMatchObject({ rawCount: 6, filteredCount: 5, dropped, accuracyLimitM: 50 });
    }
    // several at once: each position under one reason
    const mixed = await worked(23);
    await batch([
      ...[0, 1, 2, 3, 4].map((n) => mixed.step(n)),
      mixed.step(5, { ...far, isMock: true, accuracyM: 90 }),
      mixed.step(6, { ...far, accuracyM: 90 }),
      mixed.step(7, far),
      mixed.step(8, { accuracyM: 50 }), // the limit itself is good enough
    ]);
    expect(await mixed.seen()).toMatchObject({
      rawCount: 9,
      filteredCount: 6,
      dropped: { lowAccuracy: 1, mock: 1, jump: 1 },
      accuracyLimitM: 50,
    });

    // the setting changes: this day keeps its limit, a day with both has none, a new day has the new one
    const both = await worked(24);
    await batch([both.step(0), both.step(1)]);
    await setGps(A.tenantId, { accuracyThresholdM: 100 });
    try {
      expect((await mixed.seen()).accuracyLimitM).toBe(50);
      await batch([both.step(2, { accuracyM: 90 })]);
      expect(await both.seen()).toMatchObject({ rawCount: 3, filteredCount: 3, accuracyLimitM: null });
      const later = await worked(25);
      expect(await later.seen()).toMatchObject({ rawCount: 0, accuracyLimitM: null });
      await batch([later.step(0, { accuracyM: 90 })]);
      expect(await later.seen()).toMatchObject({ rawCount: 1, filteredCount: 1, accuracyLimitM: 100 });
      // received before the limit was stored: not known, never today's
      await h.owner.trackingBatchReceipt.updateMany({
        where: { tenantId: A.tenantId },
        data: { accuracyLimitM: null },
      });
      expect((await later.seen()).accuracyLimitM).toBeNull();
    } finally {
      await setGps(A.tenantId, { accuracyThresholdM: 50 });
    }
  });

  it('WebSocket: tracking.subscribe → tracking.position for employees in scope only', async () => {
    await h.app.listen(0);
    const port = (h.app.getHttpServer().address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;
    const connect = async (token: string) => {
      const s = io(url, { path: '/ws', auth: { token }, transports: ['websocket'], reconnection: false });
      await new Promise<void>((res, rej) => {
        s.on('connect', () => res());
        s.on('connect_error', rej);
      });
      return s;
    };
    const m = await connect(mgr.accessToken);
    const b = await connect(adminB.accessToken);
    const f = await connect(field.accessToken);
    const got: { userId: string }[] = [];
    const gotB: unknown[] = [];
    m.on('tracking.position', (x: { userId: string }) => got.push(x));
    b.on('tracking.position', (x: unknown) => gotB.push(x));
    const sub = (s: ReturnType<typeof io>) =>
      new Promise<{ ev: string; x: unknown }>((res) => {
        s.once('tracking.subscribed', (x: unknown) => res({ ev: 'ok', x }));
        s.once('tracking.error', (x: unknown) => res({ ev: 'error', x }));
        s.emit('tracking.subscribe', {});
      });
    expect((await sub(m)).ev).toBe('ok');
    expect((await sub(b)).ev).toBe('ok');
    expect(await sub(f)).toMatchObject({ ev: 'error', x: { code: 'FORBIDDEN' } });
    await batch([sample(0.2, { lat: LAT + 0.001 })]);
    await vi.waitFor(() => expect(got.map((g) => g.userId)).toContain(A.userId));
    expect(gotB).toHaveLength(0);
    for (const s of [m, b, f]) s.close();
    void fieldB;
  });
});
