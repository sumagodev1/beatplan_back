import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { TrackingMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { TrackingAdminService } from '../../src/tracking/tracking-admin.service.js';
import { createHarness, describeDb, type Harness, login, seedTestTenant, type Session } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const api = '/api/v1';

/**
 * Retention summarizes a day right before its positions go, past the check that keeps everybody else away from days
 * beyond the cut. A stored summary is written again only while all the positions it counted are still there: whatever
 * happens in between, the stored distance and the tracked minutes stay (positions deleted = never 0 km again).
 */
describeDb('Phase 11 — retention never overwrites stored distance and minutes', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let T: string;
  let job: InsightsFactsJob;
  let c: pg.Client;
  let field: Session;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'RSM');
    T = A.tenantId;
    job = h.app.get(InsightsFactsJob);
    c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    await h.owner.user.update({ where: { id: A.userId }, data: { createdAt: new Date('2020-01-01T00:00:00Z') } });
    await job.runTenant(T, { day: A.today, hhmm: '00:10', only: ['partitions', 'rollover'] });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: T } });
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
  beforeEach(() => gps({ rawRetentionDays: 90 }));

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

  type InTx = <X>(fn: (tx: never) => Promise<X>) => Promise<X>;
  const inTx: InTx = (fn) => h.app.get(PrismaService).withTenant(T, fn as never);
  const admin = () => h.app.get(TrackingAdminService);
  const retention = (steps: InTx = inTx) => admin().retention(steps, T, today());
  /** the steps of retention: 1 the cuts, 2 the open days, 3 the summaries of the only open day, 4 the deletion */
  const before = (n: number, fn: () => Promise<void>): InTx => {
    let k = 0;
    return async (step) => {
      if (++k === n) await fn();
      return inTx(step);
    };
  };
  const night = () =>
    h.app.get(TrackingMaintenanceJob).runTenant(T, { day: today(), only: ['summaries', 'retention'] });
  const left = (d: IsoDay) => h.owner.locationSample.count({ where: { tenantId: T, recordedOn: D(d) } });
  const dirty = (d: IsoDay) =>
    c.query(
      `INSERT INTO location_summary_dirty (tenant_id, user_id, date) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [T, A.userId, d],
    );
  /** what the reports show of this day, after every mark is worked off */
  const figures = async (d: IsoDay) => {
    await h.owner.kpiDirtyMark.create({ data: { tenantId: T, userId: A.userId, date: D(d), reason: 'test' } });
    await marks();
    const [s, f] = [await summary(d), await fact(d)];
    return {
      samples: s?.samples,
      km: Number(s?.distanceKm),
      factKm: Number(f?.distanceKm),
      tracked: f?.trackedMinutes,
      expected: f?.expectedMinutes,
    };
  };
  const TEN = ['09:00', '09:10', '09:20', '09:30', '09:40', '09:50', '10:00', '10:10', '10:20', '10:30'];
  /** a worked day with ten positions; its summary made by the job unless `open` */
  const workedDay = async (d: IsoDay, open = false) => {
    await attend(A.userId, d);
    await raw(A.userId, d, TEN);
    if (!open) await inTx((tx) => admin().summarizeIn(tx, T, 'Asia/Kolkata', d, [A.userId]));
    const was = await figures(d);
    if (!open) {
      expect(was).toMatchObject({ samples: 10 });
      expect(was.km).toBeGreaterThan(1);
      expect(was.factKm).toBe(was.km);
    }
    expect(was.tracked).toBeGreaterThan(0);
    return was;
  };
  /** more positions than the summary counted, elsewhere: a summary made from them would be another distance */
  const twelve = (d: IsoDay) =>
    Array.from({ length: 12 }, (_, k) => sample(at(d, `15:${String(k * 2).padStart(2, '0')}`), k * 7));

  it('retention twice', async () => {
    const d = addDays(today(), -41);
    const was = await workedDay(d);
    await gps({ rawRetentionDays: 30 });
    await retention();
    expect(await left(d)).toBe(0);
    await dirty(d);
    await retention();
    await night();
    expect(await figures(d)).toEqual(was);
  });

  it('stopped between the summary and the deletion, then again; also with a queue row', async () => {
    const d = addDays(today(), -42);
    const open = await workedDay(d, true);
    await gps({ rawRetentionDays: 30 });
    const stop = () => Promise.reject(new Error('stopped'));
    await expect(retention(before(4, stop))).rejects.toThrow('stopped');
    expect(await left(d)).toBe(10);
    const was = await figures(d);
    expect(was).toMatchObject({ samples: 10, tracked: open.tracked });
    expect(was.km).toBeGreaterThan(1);
    await dirty(d);
    await expect(retention(before(4, stop))).rejects.toThrow('stopped');
    expect(await figures(d)).toEqual(was);
    await retention();
    expect(await left(d)).toBe(0);
    await dirty(d);
    await retention();
    expect(await figures(d)).toEqual(was);
  });

  it('part of the positions already gone, with more late ones than were deleted', async () => {
    const d = addDays(today(), -43);
    const was = await workedDay(d);
    await c.query(`DELETE FROM location_samples WHERE tenant_id = $1 AND recorded_on = $2 AND recorded_at < $3`, [
      T,
      d,
      at(d, '10:00'),
    ]);
    await dirty(d);
    expect(await figures(d)).toEqual(was); // the facts job, inside the cut
    expect((await upload(twelve(d))).body).toMatchObject({ stored: 12 });
    expect(await left(d)).toBe(16);
    await night();
    expect(await figures(d)).toEqual(was);
    await gps({ rawRetentionDays: 30 });
    await dirty(d);
    await retention();
    expect(await left(d)).toBe(0);
    expect(await figures(d)).toEqual(was);
  });

  it('a late upload between the summary and the deletion', async () => {
    const d = addDays(today(), -44);
    await workedDay(d, true);
    await gps({ rawRetentionDays: 30 });
    let was: Awaited<ReturnType<typeof figures>> | undefined;
    await retention(
      before(4, async () => {
        was = await figures(d);
        await gps({ rawRetentionDays: 90 }); // the upload is accepted: the longer period was set just now
        expect((await upload(twelve(d))).body).toMatchObject({ stored: 12 });
      }),
    );
    expect(was).toMatchObject({ samples: 10 });
    expect(await left(d)).toBe(0);
    await night();
    expect(await figures(d)).toEqual(was);
  });

  it('a late upload that commits only after the deletion: its positions stay, the figures too', async () => {
    const d = addDays(today(), -45);
    const was = await workedDay(d);
    await gps({ rawRetentionDays: 30 });
    const other = new pg.Client({ connectionString: inject('ownerUrl') });
    await other.connect();
    try {
      await other.query('BEGIN');
      for (const s of twelve(d))
        await other.query(
          `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 10)`,
          [T, A.userId, s.recordedAt, d, s.lat, s.lng],
        );
      await retention();
      expect(await left(d)).toBe(0);
      await other.query('COMMIT');
    } finally {
      await other.end();
    }
    expect(await left(d)).toBe(12);
    await dirty(d);
    await gps({ rawRetentionDays: 90 });
    expect(await figures(d)).toEqual(was);
    await gps({ rawRetentionDays: 30 });
    await dirty(d);
    await retention();
    expect(await left(d)).toBe(0);
    expect(await figures(d)).toEqual(was);
  });

  it('retention at 30 days, then 90 again: a phone brings more old positions than were deleted', async () => {
    const d = addDays(today(), -46);
    const was = await workedDay(d);
    await gps({ rawRetentionDays: 30 });
    await retention();
    await gps({ rawRetentionDays: 90 });
    expect((await upload(twelve(d))).body).toMatchObject({ stored: 12 });
    await night();
    expect(await figures(d)).toEqual(was);
    await dirty(d);
    expect(await figures(d)).toEqual(was);
  });

  it('nothing deleted: late positions still change the figures, inside the cut and right before the deletion', async () => {
    const [near, far] = [addDays(today(), -20), addDays(today(), -47)];
    for (const d of [near, far]) {
      const was = await workedDay(d);
      expect((await upload(twelve(d))).body).toMatchObject({ stored: 12 });
      if (d === far) {
        await c.query(`DELETE FROM location_summary_dirty WHERE tenant_id = $1`, [T]);
        await gps({ rawRetentionDays: 30 });
        await retention();
        expect(await left(d)).toBe(0);
      }
      const now = await figures(d);
      expect(now.samples).toBe(22);
      expect(now.km).toBeGreaterThan(was.km);
    }
  });
});
