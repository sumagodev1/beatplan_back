import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject, vi } from 'vitest';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { FACTS, FactsService } from '../../src/insights/facts/facts.service.js';
import { TrackingMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { TrackingAdminService } from '../../src/tracking/tracking-admin.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  webLogin,
} from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const api = '/api/v1';

/**
 * Phase 11 B3c review round (second comparison + security audit of eafaae1): positions older than the raw retention,
 * the request limit, definer trigger functions, the partition bound.
 */
describeDb('Phase 11 B3c review round', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let T: string;
  let job: InsightsFactsJob;
  let c: pg.Client;
  let field: Session;
  let pn = 0;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'B3R');
    B = await seedTestTenant(h, 'B3S');
    T = A.tenantId;
    job = h.app.get(InsightsFactsJob);
    c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    await c.query(`SET statement_timeout = '60s'`);
    for (const x of [A, B]) {
      await h.owner.user.update({ where: { id: x.userId }, data: { createdAt: new Date('2020-01-01T00:00:00Z') } });
      await job.runTenant(x.tenantId, { day: x.today, hhmm: '00:10', only: ['partitions', 'rollover'] });
      await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: x.tenantId } });
      await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: x.tenantId } });
    }
    await gps({
      trackingDays: 'ALL_DAYS',
      trackingStart: '00:00',
      trackingEnd: '23:59',
      workWindowOnly: false,
      rawRetentionDays: 90,
    });
    field = await login(h, A.code);
    const cfg = (await h.http().get(`${api}/mobile/tracking/config`).set(field.headers).expect(200)).body.data;
    await h
      .http()
      .post(`${api}/mobile/tracking/consent`)
      .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
      .send({ disclosureVersion: cfg.consent.disclosureVersion, policyHash: cfg.consent.policyHash })
      .expect(200);
  }, 180_000);
  afterAll(async () => {
    await c?.end();
    await h?.close();
  });

  async function gps(v: Record<string, unknown>) {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: T } });
    const pd = (t.policyDefaults ?? {}) as Record<string, object>;
    await h.owner.tenant.update({
      where: { id: T },
      data: { policyDefaults: { ...pd, gps: { ...(pd.gps ?? {}), ...v } } as never, configVersion: { increment: 1 } },
    });
  }
  const today = () => A.today;
  const at = (d: IsoDay, hhmm: string) => new Date(`${d}T${hhmm}:00+05:30`);
  /** the marks step until no mark and no range mark of the organization is left (at least once) */
  const marks = async () => {
    const left = async () =>
      (await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })) +
      (await h.owner.kpiRangeMark.count({ where: { tenantId: T } }));
    for (let i = 0; i < 10 && (i === 0 || (await left()) > 0); i++)
      await job.runTenant(T, { day: today(), hhmm: '10:00', only: ['marks'] });
    expect(await left()).toBe(0);
  };
  const summary = (d: IsoDay, u = A.userId) =>
    h.owner.locationDailySummary.findFirst({ where: { tenantId: T, userId: u, date: D(d) } });
  const fact = (d: IsoDay, u = A.userId) =>
    h.owner.kpiDailyFact.findFirst({ where: { tenantId: T, userId: u, date: D(d), edition: 'LIVE' } });
  const km = async (d: IsoDay, u = A.userId) => [
    Number((await summary(d, u))?.distanceKm ?? NaN),
    Number((await fact(d, u))?.distanceKm ?? NaN),
  ];
  /** a stored summary as the nightly job made it while the positions were there */
  const seedSummary = async (d: IsoDay, distanceKm: number, samples = 90, u = A.userId) => {
    await h.owner.locationDailySummary.deleteMany({ where: { tenantId: T, userId: u, date: D(d) } });
    await h.owner.locationDailySummary.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        userId: u,
        date: D(d),
        samples,
        distanceKm,
        stops: [],
        movingMinutes: 60,
        idleMinutes: 40,
        mockCount: 0,
        computedAt: new Date(),
      } as never,
    });
    await marks();
  };
  const raw = async (u: string, d: IsoDay, times: string[]) => {
    for (const [k, t] of times.entries())
      await c.query(
        `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 18.52, $5, 10)`,
        [T, u, at(d, t), d, 73.85 + k / 100],
      );
  };
  const attend = async (u: string, d: IsoDay) => {
    await h.owner.attendanceDay.deleteMany({ where: { tenantId: T, userId: u, date: D(d) } });
    return h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        userId: u,
        date: D(d),
        checkInAt: at(d, '00:01'),
        checkOutAt: d === today() ? null : at(d, '23:58'),
        source: 'SYNC',
      },
    });
  };
  const upload = async (samples: object[]) => {
    const id = randomUUID();
    const r = await h
      .http()
      .post(`${api}/mobile/tracking/batches`)
      .set({ ...field.headers, 'Idempotency-Key': id })
      .send({ batchId: id, deviceTime: new Date().toISOString(), samples });
    return { id, status: r.status, body: r.body.data };
  };
  const sample = (t: Date, k = 0) => ({ recordedAt: t.toISOString(), lat: 18.52, lng: 73.85 + k / 100, accuracyM: 10 });
  const trackingMarks = async () =>
    (
      await h.owner.kpiDirtyMark.findMany({
        where: { tenantId: T, userId: A.userId, reason: 'tracking_batches' },
        select: { date: true },
      })
    ).map((m) => m.date.toISOString().slice(0, 10));
  const person = async () => {
    const u = await h.owner.user.create({
      data: {
        tenantId: T,
        name: `Round ${++pn}`,
        mobile: `97${String(Date.now()).slice(-6)}${String(pn).padStart(2, '0')}`,
        employeeCode: `B3R-${pn}-${randomUUID().slice(0, 4)}`,
        createdAt: new Date('2020-01-01T00:00:00Z'),
      },
    });
    return u.id;
  };
  const app = async <X>(tenant: string, fn: (a: pg.Client) => Promise<X>) => {
    const a = new pg.Client({ connectionString: inject('appUrl') });
    await a.connect();
    try {
      await a.query(`SET statement_timeout = '30s'`);
      await a.query('BEGIN');
      await a.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenant]);
      const r = await fn(a);
      await a.query('COMMIT');
      return r;
    } finally {
      await a.end();
    }
  };

  // ───────────────────────── M1: positions older than the raw retention ─────────────────────────

  it('M1 an upload with samples past the raw retention marks only the days it stored; stored distances stay', async () => {
    const old = addDays(today(), -200);
    await seedSummary(old, 42.5);
    expect(await km(old)).toEqual([42.5, 42.5]);
    const d2 = addDays(today(), -2);
    await attend(A.userId, d2);
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    // one very old sample (390 days), one of a day whose summary is stored (200 days), two of the day before yesterday
    const r = await upload([
      sample(new Date(Date.now() - 390 * 86_400_000)),
      sample(at(old, '11:00')),
      sample(at(d2, '10:00'), 1),
      sample(at(d2, '10:30'), 2),
    ]);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ received: 4, stored: 2, dropped: { tooOld: 2 } });
    // the receipt's span is that of the stored samples; the marks and the summary queue only their day
    const rec = await h.owner.trackingBatchReceipt.findFirstOrThrow({ where: { tenantId: T, batchId: r.id } });
    expect([rec.firstSampleAt, rec.lastSampleAt]).toEqual([at(d2, '10:00'), at(d2, '10:30')]);
    expect(await trackingMarks()).toEqual([d2]);
    const queue = await h.owner.$queryRaw<{ d: string }[]>`
      SELECT date::text AS d FROM location_summary_dirty WHERE tenant_id = ${T}::uuid AND user_id = ${A.userId}::uuid`;
    expect(queue.map((x) => x.d)).toEqual([d2]);
    await marks();
    expect(await km(old)).toEqual([42.5, 42.5]);
    expect((await summary(d2))?.samples).toBe(2);
    // a batch that stored nothing has no span and marks nothing (a sample of 1970 too)
    const none = await upload([
      sample(new Date('1970-01-02T10:00:00Z')),
      sample(new Date(Date.now() - 300 * 86_400_000)),
    ]);
    if (none.status === 200) {
      expect(none.body).toMatchObject({ stored: 0, dropped: { tooOld: 2 } });
      const rec2 = await h.owner.trackingBatchReceipt.findFirstOrThrow({ where: { tenantId: T, batchId: none.id } });
      expect([rec2.firstSampleAt, rec2.lastSampleAt]).toEqual([null, null]);
    } else expect(none.status).toBe(400);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
    expect(await km(old)).toEqual([42.5, 42.5]);
  });

  it('M1 a mark and a queue row that waited until retention deleted the positions keep the distance (job and night)', async () => {
    const d = addDays(today(), -95);
    await seedSummary(d, 17.25);
    // as a batch left them before the positions went
    await h.owner.kpiDirtyMark.create({
      data: { tenantId: T, userId: A.userId, date: D(d), reason: 'tracking_batches' },
    });
    await c.query(`INSERT INTO location_summary_dirty (tenant_id, user_id, date) VALUES ($1, $2, $3)`, [
      T,
      A.userId,
      d,
    ]);
    await marks();
    expect(await km(d)).toEqual([17.25, 17.25]);
    // the nightly summaries take the queue too
    await c.query(`INSERT INTO location_summary_dirty (tenant_id, user_id, date) VALUES ($1, $2, $3)`, [
      T,
      A.userId,
      d,
    ]);
    await h.app
      .get(PrismaService)
      .withTenant(T, (tx) => h.app.get(TrackingAdminService).summarize(tx, T, addDays(today(), -1)));
    expect(await km(d)).toEqual([17.25, 17.25]);
    const left = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM location_summary_dirty WHERE tenant_id = ${T}::uuid AND date = ${d}::date`;
    expect(left[0]!.n).toBe(0);
  });

  it('M1 inside the raw cut: a partly deleted day keeps its summary; a day without positions gets no row; new ones count', async () => {
    const u = await person();
    const part = addDays(today(), -20);
    await raw(u, part, ['09:00', '09:10', '09:20', '09:30', '09:40', '09:50']);
    const late = addDays(today(), -3);
    await raw(u, late, ['09:00', '09:10']);
    const run = (d: IsoDay) =>
      h.app.get(PrismaService).withTenant(T, async (tx) => {
        await tx.$executeRaw`INSERT INTO location_summary_dirty (tenant_id, user_id, date) VALUES (${T}::uuid, ${u}::uuid, ${d}::date) ON CONFLICT DO NOTHING`;
        return h.app.get(TrackingAdminService).summarize(tx, T, addDays(today(), -1));
      });
    await run(part);
    await run(late);
    const whole = await summary(part, u);
    expect(whole?.samples).toBe(6);
    // part of the day is deleted (as retention does it by time): the stored summary stays
    await c.query(`DELETE FROM location_samples WHERE user_id = $1 AND recorded_at < $2`, [u, at(part, '09:25')]);
    await run(part);
    const kept = await summary(part, u);
    expect([kept?.samples, Number(kept?.distanceKm)]).toEqual([6, Number(whole!.distanceKm)]);
    // a day without a summary whose positions are gone: no row (not one with 0 km)
    const gone = addDays(today(), -40);
    await run(gone);
    expect(await summary(gone, u)).toBeNull();
    // positions that come late for a kept day: the summary is made again with them
    await raw(u, late, ['10:00', '10:10']);
    await run(late);
    expect((await summary(late, u))?.samples).toBe(4);
  });

  it('S4 raw retention 90 → 30 (run) → 90 and a corrected attendance: the stored minutes and summary stay', async () => {
    const u = await person();
    const d = addDays(today(), -45);
    const a = await h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        userId: u,
        date: D(d),
        checkInAt: at(d, '09:00'),
        checkOutAt: at(d, '13:00'),
        source: 'SYNC',
      },
    });
    await raw(u, d, ['09:00', '09:10', '09:20', '09:30']);
    await h.app.get(PrismaService).withTenant(T, async (tx) => {
      await tx.$executeRaw`INSERT INTO location_summary_dirty (tenant_id, user_id, date) VALUES (${T}::uuid, ${u}::uuid, ${d}::date)`;
      await h.app.get(TrackingAdminService).summarize(tx, T, addDays(today(), -1));
    });
    await h.owner.kpiDirtyMark.create({ data: { tenantId: T, userId: u, date: D(d), reason: 'test' } });
    await marks();
    const before = await fact(d, u);
    const sum = await summary(d, u);
    expect(before?.trackedMinutes).toBeGreaterThan(0);
    await gps({ rawRetentionDays: 30 });
    await h.app.get(TrackingAdminService).retention((fn) => h.app.get(PrismaService).withTenant(T, fn), T, today());
    await gps({ rawRetentionDays: 90 });
    expect(await h.owner.locationSample.count({ where: { tenantId: T, userId: u } })).toBe(0);
    await h.owner.attendanceDay.update({ where: { id: a.id }, data: { note: 'corrected' } });
    await c.query(`INSERT INTO location_summary_dirty (tenant_id, user_id, date) VALUES ($1, $2, $3)`, [T, u, d]);
    await h.owner.kpiDirtyMark.create({ data: { tenantId: T, userId: u, date: D(d), reason: 'tracking_batches' } });
    await marks();
    const after = await fact(d, u);
    expect([after?.expectedMinutes, after?.trackedMinutes]).toEqual([before?.expectedMinutes, before?.trackedMinutes]);
    const now = await summary(d, u);
    expect([now?.samples, Number(now?.distanceKm)]).toEqual([sum!.samples, Number(sum!.distanceKm)]);
  });

  // ───────────────────────── code review of eafaae1 (rev-s): M1, M2, C1, C5 ─────────────────────────

  const night = (only: string[]) => h.app.get(TrackingMaintenanceJob).runTenant(T, { day: today(), only });

  it('review S1b: an upload refused as too old, then the night job alone: the stored summary stays', async () => {
    await gps({ rawRetentionDays: 30 });
    try {
      const d = addDays(today(), -45);
      await seedSummary(d, 33.3);
      const r = await upload([sample(at(d, '10:00'))]);
      expect(r.body).toMatchObject({ stored: 0, dropped: { tooOld: 1 } });
      await night(['summaries']);
      await marks();
      expect(await km(d)).toEqual([33.3, 33.3]);
    } finally {
      await gps({ rawRetentionDays: 90 });
    }
  });

  it.each([
    ['with a daily summary', true],
    ['without a daily summary', false],
  ])(
    'review M2/S2 (%s): retention 30 deletes, 90 again, then a holiday on the day: minutes stay 480 of 480',
    async (_n, withSummary) => {
      const u = await person();
      const d = addDays(today(), -50);
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: T,
          userId: u,
          date: D(d),
          checkInAt: at(d, '09:00'),
          checkOutAt: at(d, '17:00'),
          source: 'SYNC',
        },
      });
      await c.query(
        `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
         SELECT gen_random_uuid(), $1, $2, t, $3::date, 18.52 + k * 0.001, 73.85, 10
           FROM generate_series($4::timestamptz, $5::timestamptz, INTERVAL '5 min') WITH ORDINALITY x(t, k)`,
        [T, u, d, at(d, '09:00'), at(d, '17:00')],
      );
      if (withSummary)
        await h.app.get(PrismaService).withTenant(T, async (tx) => {
          await tx.$executeRaw`INSERT INTO location_summary_dirty (tenant_id, user_id, date) VALUES (${T}::uuid, ${u}::uuid, ${d}::date)`;
          await h.app.get(TrackingAdminService).summarize(tx, T, addDays(today(), -1));
        });
      await h.owner.kpiDirtyMark.create({ data: { tenantId: T, userId: u, date: D(d), reason: 'test' } });
      await marks();
      const before = await fact(d, u);
      expect([before?.expectedMinutes, before?.trackedMinutes]).toEqual([480, 480]);
      const sum = await summary(d, u);
      expect(!!sum).toBe(withSummary);
      await gps({ rawRetentionDays: 30 });
      await night(['retention']);
      await gps({ rawRetentionDays: 90 });
      expect(await h.owner.locationSample.count({ where: { tenantId: T, userId: u } })).toBe(0);
      const hol = await h.owner.holiday.create({ data: { tenantId: T, name: 'H', typeCode: 'NATIONAL', date: D(d) } });
      try {
        await marks();
        const after = await fact(d, u);
        expect([after?.expectedMinutes, after?.trackedMinutes]).toEqual([480, 480]);
        if (withSummary) expect(Number((await summary(d, u))?.distanceKm)).toBe(Number(sum!.distanceKm));
        // without one, retention made it from all the positions before it deleted them (B3d: summaries before deletion)
        else expect((await summary(d, u))?.samples).toBe(97);
      } finally {
        await h.owner.holiday.delete({ where: { id: hol.id } });
        await marks();
      }
    },
  );

  it('review C1/S9: the night job reads, a late batch commits, the facts job runs meanwhile: the right figure stays', async () => {
    const u = await person();
    const d = addDays(today(), -1);
    const put = async (db: pg.Client, from: string, n: number, k0: number) => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m, batch_id)
         SELECT gen_random_uuid(), $1, $2, $3::timestamptz + g * INTERVAL '5 min', $4::date, 18.52 + ($6::int + g) * 0.01,
                73.85, 10, $7
           FROM generate_series(0, $5::int - 1) g`,
        [T, u, at(d, from), d, n, k0, id],
      );
      await db.query(
        `INSERT INTO tracking_batches (tenant_id, user_id, batch_id, received, stored, first_sample_at, last_sample_at)
         VALUES ($1, $2, $3, $4, $4, $5, $5::timestamptz + ($4::int - 1) * INTERVAL '5 min')`,
        [T, u, id, n, at(d, from)],
      );
    };
    await put(c, '09:00', 6, 0);
    await marks();
    const admin = h.app.get(TrackingAdminService);
    const real = admin.tracksOf.bind(admin);
    let once = true;
    let read!: () => void;
    let go!: () => void;
    const hasRead = new Promise<void>((r) => (read = r));
    const mayWrite = new Promise<void>((r) => (go = r));
    const spy = vi.spyOn(admin, 'tracksOf').mockImplementation(async (...a) => {
      const first = once && a[4].includes(u);
      if (first) once = false;
      const r = await real(...a);
      if (first) {
        read();
        await mayWrite;
      }
      return r;
    });
    try {
      const nightRun = night(['summaries']);
      await hasRead;
      const other = new pg.Client({ connectionString: inject('ownerUrl') });
      await other.connect();
      await put(other, '12:00', 6, 6);
      await other.end();
      // the facts job starts while the night job holds this person: it waits for it (before C1 it wrote first)
      const facts = job.runTenant(T, { day: today(), hhmm: '10:01', only: ['marks'] });
      await new Promise((r) => setTimeout(r, 1_000));
      go();
      await nightRun;
      await facts;
    } finally {
      spy.mockRestore();
    }
    await marks();
    const right = await h.app.get(PrismaService).withTenant(T, (tx) => admin.tracksOf(tx, T, 'Asia/Kolkata', d, [u]));
    const want = Math.round(right.get(u)!.f.distanceKm * 1000) / 1000;
    expect((await summary(d, u))?.samples).toBe(12);
    expect(Number((await summary(d, u))?.distanceKm.toFixed(3))).toBe(want);
    expect(Number((await fact(d, u))?.distanceKm)).toBe(want);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
  });

  it('review C5: roles given or taken away, a status master and a policy change mark today and yesterday', async () => {
    await clear();
    const ranges = async () =>
      (
        await h.owner.kpiRangeMark.findMany({
          where: { tenantId: T },
          select: { userId: true, fromDay: true, toDay: true, reason: true },
          orderBy: { id: 'asc' },
        })
      ).map(
        (r) =>
          `${r.reason}:${r.userId ?? 'ALL'}:${r.fromDay.toISOString().slice(0, 10)}..${r.toDay.toISOString().slice(0, 10)}`,
      );
    const y = addDays(today(), -1);
    const u = await person();
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: T, deletedAt: null } });
    const db = h.app.get(PrismaService);
    await db.withTenant(T, (tx) => tx.userRole.create({ data: { tenantId: T, userId: u, roleId: role.id } }));
    await db.withTenant(T, (tx) => tx.userRole.deleteMany({ where: { userId: u } }));
    // N1 (security check of f153a02): a person's two days go straight into kpi_dirty_marks, no range mark
    expect(await ranges()).toEqual([]);
    const own = await h.owner.kpiDirtyMark.findMany({ where: { tenantId: T }, orderBy: { id: 'asc' } });
    expect(own.map((m) => `${m.reason}:${m.userId}:${m.date.toISOString().slice(0, 10)}`).sort()).toEqual(
      [y, y, today(), today()].map((d) => `roles:${u}:${d}`),
    );
    await clear();
    // the kind of an attendance status (a master value's metadata)
    const v = await h.owner.$queryRaw<{ id: string }[]>`
      SELECT v.id::text FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.tenant_id = ${T}::uuid AND l.key = 'attendance_status' AND v.deleted_at IS NULL LIMIT 1`;
    await db.withTenant(
      T,
      (tx) =>
        tx.$executeRaw`UPDATE master_values SET metadata = metadata || '{"b3cRound": true}'::jsonb WHERE id = ${v[0]!.id}::uuid`,
    );
    // a role's permissions
    await db.withTenant(T, (tx) =>
      tx.role.update({ where: { id: role.id }, data: { permissionKeys: [...role.permissionKeys, 'kpi.b3c.round'] } }),
    );
    await gps({ periodicMinutes: 7 });
    expect(await ranges()).toEqual([
      `masters:ALL:${y}..${today()}`,
      `roles:ALL:${y}..${today()}`,
      `policy:ALL:${y}..${today()}`,
    ]);
    // a change that counts for nothing marks nothing
    await db.withTenant(T, (tx) => tx.role.update({ where: { id: role.id }, data: { updatedAt: new Date() } }));
    expect(await ranges()).toHaveLength(3);
    await db.withTenant(T, (tx) =>
      tx.role.update({ where: { id: role.id }, data: { permissionKeys: role.permissionKeys } }),
    );
    await db.withTenant(
      T,
      (tx) => tx.$executeRaw`UPDATE master_values SET metadata = metadata - 'b3cRound' WHERE id = ${v[0]!.id}::uuid`,
    );
    await gps({ periodicMinutes: 5 });
    await marks();
    await clear();
  });

  // ───────────────────────── S2 / S3 / timeout: the request ─────────────────────────

  const refresh = (ids: string[]) => h.app.get(FactsService).refresh(T, ids, today());
  const markDays = async (ids: string[], days: number, perDay = 1, reason = 'test') => {
    for (const u of ids)
      await c.query(
        `INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
         SELECT $1, $2, d::date, $5 FROM generate_series(CURRENT_DATE - $3::int, CURRENT_DATE - 1, INTERVAL '1 day') d
          CROSS JOIN generate_series(1, $4::int)`,
        [T, u, days, perDay, reason],
      );
  };
  const clear = async () => {
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: T } });
  };

  it('S2 the limit counts person-days, not marks: few busy days are calculated; 501 and 61 days answer asOf', async () => {
    await clear();
    const people = [A.userId, ...(await Promise.all(Array.from({ length: 24 }, () => person())))];
    // 2 person-days with 600 marks each
    await markDays([A.userId], 2, 600);
    expect(await refresh([A.userId])).toEqual({ fresh: true });
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
    // 25 people x 20 days = 500 person-days: calculated; one more: asOf, nothing taken
    await markDays(people, 20);
    expect(await refresh(people)).toEqual({ fresh: true });
    await markDays(people, 20);
    await markDays([people[1]!], 21);
    const r = await refresh(people);
    expect(r.fresh).toBe(false);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(521);
    await clear();
    // one person: 60 distinct days are calculated, 61 answer asOf
    await markDays([A.userId], 60);
    expect(await refresh([A.userId])).toEqual({ fresh: true });
    await markDays([A.userId], 61);
    expect((await refresh([A.userId])).fresh).toBe(false);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(61);
    await clear();
  });

  it('S2 marks that arrive while the request waits for its locks are counted again', async () => {
    await clear();
    await h.owner.kpiDirtyMark.create({ data: { tenantId: T, userId: A.userId, date: D(today()), reason: 'test' } });
    await c.query('BEGIN');
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('kpi-facts:' || $1 || ':' || $2, 0))`, [T, A.userId]);
    await c.query(
      `INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
       SELECT $1, $2, d::date, 'range:x' FROM generate_series(CURRENT_DATE - 1500, CURRENT_DATE - 1, INTERVAL '1 day') d`,
      [T, A.userId],
    );
    const p = refresh([A.userId]);
    await new Promise((r) => setTimeout(r, 500));
    await c.query('COMMIT');
    expect((await p).fresh).toBe(false);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(1501);
    await clear();
  });

  it('S2 a request whose transaction runs out of time answers asOf (no error), the marks stay', async () => {
    await clear();
    await h.owner.kpiDirtyMark.create({ data: { tenantId: T, userId: A.userId, date: D(today()), reason: 'test' } });
    const keep = { wait: FACTS.requestLockWaitMs, time: FACTS.requestTimeoutMs };
    const facts = FACTS as unknown as Record<'requestLockWaitMs' | 'requestTimeoutMs', number>;
    facts.requestLockWaitMs = 5_000;
    facts.requestTimeoutMs = 400;
    await c.query('BEGIN');
    try {
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('kpi-facts:' || $1 || ':' || $2, 0))`, [
        T,
        A.userId,
      ]);
      const r = await refresh([A.userId]);
      expect(r.fresh).toBe(false);
    } finally {
      await c.query('COMMIT');
      Object.assign(FACTS, { requestLockWaitMs: keep.wait, requestTimeoutMs: keep.time });
    }
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(1);
    expect(await refresh([A.userId])).toEqual({ fresh: true });
  });

  it('S3 not fresh while a range mark (everybody or the person) or a set-aside day of these people waits', async () => {
    await clear();
    const day = D(addDays(today(), -5));
    await h.owner.kpiRangeMark.create({ data: { tenantId: T, fromDay: day, toDay: D(today()), reason: 'holidays' } });
    expect((await refresh([A.userId])).fresh).toBe(false);
    await clear();
    await h.owner.kpiRangeMark.create({
      data: { tenantId: T, userId: A.userId, fromDay: day, toDay: D(today()), reason: 'calendar' },
    });
    expect((await refresh([A.userId])).fresh).toBe(false);
    // a range of somebody else does not concern this person
    await clear();
    const other = await person();
    await h.owner.kpiRangeMark.create({
      data: { tenantId: T, userId: other, fromDay: day, toDay: D(today()), reason: 'calendar' },
    });
    expect(await refresh([A.userId])).toEqual({ fresh: true });
    await clear();
    await h.owner.kpiDirtyMark.create({
      data: { tenantId: T, userId: A.userId, date: D(today()), reason: 'failed:visits' },
    });
    const r = await refresh([A.userId]);
    expect(r).toMatchObject({ fresh: false, asOf: expect.any(Date) });
    await clear();
    expect(await refresh([A.userId])).toEqual({ fresh: true });
  });

  // ───────────────────────── S1 / S5: the database ─────────────────────────

  it('S1 no SECURITY DEFINER trigger function can be executed by PUBLIC or the API role (catalogue)', async () => {
    const r = await h.owner.$queryRaw<{ f: string }[]>`
      SELECT p.oid::regprocedure::text AS f FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND p.prorettype = 'trigger'::regtype
         AND (has_function_privilege('beatplan_app', p.oid, 'EXECUTE')
              OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                          WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))
       ORDER BY 1`;
    expect(r.map((x) => x.f)).toEqual([]);
    const all = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND p.prorettype = 'trigger'::regtype`;
    expect(all[0]!.n).toBeGreaterThan(5);
  });

  it('S1 the API role of A cannot feed a definer trigger function rows of B (role history, holidays)', async () => {
    const hist = () =>
      h.owner.$queryRaw<{ n: number; open: number }[]>`
        SELECT count(*)::int AS n, count(*) FILTER (WHERE valid_to IS NULL)::int AS open FROM role_assignment_history
         WHERE tenant_id = ${B.tenantId}::uuid AND user_id = ${B.userId}::uuid`;
    const ranges = () => h.owner.kpiRangeMark.count({ where: { tenantId: B.tenantId } });
    const before = [await hist(), await ranges()];
    const e1 = await app(T, async (a) => {
      await a.query(`CREATE TEMP TABLE x (tenant_id uuid, user_id uuid, role_id uuid)`);
      await a.query(
        `CREATE TRIGGER t AFTER INSERT OR DELETE ON x FOR EACH ROW EXECUTE FUNCTION public.role_assignment_history_track()`,
      );
    }).then(
      () => 'ok',
      (x: Error) => x.message,
    );
    expect(e1).toMatch(/permission denied/);
    const e2 = await app(T, async (a) => {
      await a.query(`CREATE TEMP TABLE y (tenant_id uuid, date date)`);
      await a.query(
        `CREATE TRIGGER t AFTER INSERT ON y REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.kpi_mark_holidays_ins()`,
      );
    }).then(
      () => 'ok',
      (x: Error) => x.message,
    );
    expect(e2).toMatch(/permission denied/);
    expect([await hist(), await ranges()]).toEqual(before);
    // the real triggers still work: a role given in A writes A's history
    const ra = await h.owner.role.findFirstOrThrow({ where: { tenantId: T, deletedAt: null } });
    const u = await person();
    await h.app
      .get(PrismaService)
      .withTenant(T, (tx) => tx.userRole.create({ data: { tenantId: T, userId: u, roleId: ra.id } }));
    const mine = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM role_assignment_history WHERE tenant_id = ${T}::uuid AND user_id = ${u}::uuid`;
    expect(mine[0]!.n).toBe(1);
  });

  it('S5 the API role creates fact partitions only from 60 months back to 12 months ahead', async () => {
    const call = (from: string) =>
      app(T, (a) => a.query(`SELECT ensure_kpi_fact_partitions($1::date, 1) AS n`, [from])).then(
        () => 'ok',
        (x: Error) => x.message,
      );
    const month = (k: number) => {
      const m = new Date();
      m.setUTCDate(1);
      m.setUTCMonth(m.getUTCMonth() + k);
      return m.toISOString().slice(0, 10);
    };
    expect(await call(month(13))).toMatch(/first month out of range/);
    expect(await call(month(-61))).toMatch(/first month out of range/);
    expect(await call('2099-01-01')).toMatch(/first month out of range/);
    expect(await call(month(0))).toBe('ok');
    expect(await call(month(12))).toBe('ok');
    expect(await call(month(-60))).toBe('ok');
  });
  // ───────────────────────── security check of f153a02: N1 ─────────────────────────

  it('N1: a role given to 3,000 people and the bulk move of its holders mark their days in one statement each, and one marks run works them off', async () => {
    const O = B.tenantId;
    const N = 3000;
    const db = h.app.get(PrismaService);
    const left = async () => ({
      marks: await h.owner.kpiDirtyMark.count({ where: { tenantId: O } }),
      ranges: await h.owner.kpiRangeMark.count({ where: { tenantId: O } }),
    });
    const role = (key: string) =>
      h.owner.role.create({
        data: {
          tenantId: O,
          key,
          name: key,
          permissionKeys: ['visit.record.view'],
          dataScope: 'OWN',
          status: 'ACTIVE',
          calculatedChannel: 'MOBILE',
          confirmedChannel: 'MOBILE',
          isSystem: false,
        } as never,
      });
    const [from, to] = [await role('N1_FROM'), await role('N1_TO')];
    await c.query(
      `INSERT INTO users (id, tenant_id, full_name, mobile, employee_code, created_at, updated_at)
       SELECT gen_random_uuid(), $1, 'N1 ' || g, '96' || lpad(g::text, 8, '0'), 'N1-' || g, '2020-01-01', now()
         FROM generate_series(1, $2::int) g`,
      [O, N],
    );
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: O } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: O } });
    const run = async () => {
      const t0 = Date.now();
      await job.runTenant(O, { day: B.today, hhmm: '10:00', only: ['marks'] });
      return Date.now() - t0;
    };
    const timings: Record<string, number | number[]> = {};
    // giving the role: one statement
    let t0 = Date.now();
    await db.withTenant(
      O,
      (tx) =>
        tx.$executeRaw`INSERT INTO user_roles (id, tenant_id, user_id, role_id, created_at)
        SELECT gen_random_uuid(), u.tenant_id, u.id, ${from.id}::uuid, now() FROM users u
         WHERE u.tenant_id = ${O}::uuid AND u.employee_code LIKE 'N1-%'`,
    );
    timings.give = Date.now() - t0;
    expect(await left()).toEqual({ marks: 2 * N, ranges: 0 });
    timings.giveRuns = [];
    for (let i = 0; i < 5 && (await left()).marks > 0; i++) timings.giveRuns.push(await run());
    expect(await left()).toEqual({ marks: 0, ranges: 0 });
    // the bulk move of the holders (deactivate with reassignment): insert for everybody, then delete
    const admin = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    t0 = Date.now();
    await h
      .http()
      .post(`${api}/admin/roles/${from.id}/deactivate`)
      .set(admin.headers)
      .send({ reason: 'N1 bulk move', version: from.version, reassignToRoleId: to.id })
      .expect(200);
    timings.move = Date.now() - t0;
    // and the role's own status: one range mark for the organization (a role reaches many people)
    expect(await left()).toEqual({ marks: 4 * N, ranges: 1 });
    timings.moveRuns = [];
    for (let i = 0; i < 5 && Object.values(await left()).some((n) => n > 0); i++) timings.moveRuns.push(await run());
    expect(await left()).toEqual({ marks: 0, ranges: 0 });
    // every person's yesterday and today are calculated
    const facts = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM kpi_daily_facts f JOIN users u ON u.id = f.user_id
       WHERE f.tenant_id = ${O}::uuid AND u.employee_code LIKE 'N1-%' AND f.edition = 'LIVE'
         AND f.date IN (${B.today}::date, ${B.today}::date - 1)`;
    expect(Number(facts[0]!.n)).toBe(2 * N);
    process.stdout.write(`N1 timings (ms) ${JSON.stringify(timings)}\n`);
    expect(timings.giveRuns).toHaveLength(1);
    expect(timings.moveRuns).toHaveLength(1);
  }, 600_000);
});
