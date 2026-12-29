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
 * B3d, P11-B74 (review of the retention rule, third case; cases R1–R3 from the reviewer's trial rev-ret): retention
 * marks a summary final (`raw_deleted_at`) in the transaction that deletes positions of its day. Such a summary, and
 * the GPS parts of its facts, are never written again — whatever comes later. Summaries from before that column keep
 * the counting rule (R2: positions deleted by hand, not by retention).
 */
describeDb('Phase 11 B3d — a summary is final once retention deleted positions of its day', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let T: string;
  let job: InsightsFactsJob;
  let c: pg.Client;
  let field: Session;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'RVR');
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

  it('R1 upload begun before retention summarizes, committed after the deletion', async () => {
    const d = addDays(today(), -48);
    await workedDay(d, true); // ten positions, no summary yet
    await gps({ rawRetentionDays: 30 });
    const other = new pg.Client({ connectionString: inject('ownerUrl') });
    await other.connect();
    await other.query('BEGIN');
    for (const s of twelve(d))
      await other.query(
        `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 10)`,
        [T, A.userId, s.recordedAt, d, s.lat, s.lng],
      );
    await retention();
    const was = await figures(d);
    await other.query('COMMIT');
    await other.end();
    expect(await left(d)).toBe(12);
    const s = await summary(d);
    expect([s?.samples, s?.rawDeletedAt instanceof Date]).toEqual([10, true]);
    await retention();
    expect(await left(d)).toBe(0);
    expect(await figures(d)).toEqual(was);
  });

  it('R2 same, but the summary was made by the night job inside the cut, then part deleted', async () => {
    const d = addDays(today(), -21);
    await workedDay(d, true);
    const other = new pg.Client({ connectionString: inject('ownerUrl') });
    await other.connect();
    await other.query('BEGIN');
    const s = twelve(d)[0]!;
    await other.query(
      `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 10)`,
      [T, A.userId, s.recordedAt, d, s.lat, s.lng],
    );
    await inTx((tx) => admin().summarizeIn(tx, T, 'Asia/Kolkata', d, [A.userId]));
    await other.query('COMMIT');
    await other.end();
    const was = await figures(d);
    await dirty(d);
    const more = await figures(d); // nothing deleted: the late one must be counted
    expect(more.km).toBeGreaterThan(was.km);
    expect(more.samples).toBe(11);
    await c.query(`DELETE FROM location_samples WHERE tenant_id = $1 AND recorded_on = $2 AND recorded_at < $3`, [
      T,
      d,
      at(d, '09:05'),
    ]);
    await dirty(d);
    expect(await figures(d)).toEqual(more);
  });

  it('R3 a person with a longer period than the organization: positions beyond the cut, two nights', async () => {
    const d = addDays(today(), -49);
    await gps({ rawRetentionDays: 90 });
    await attend(A.userId, d);
    expect((await upload(TEN.map((t, k) => sample(at(d, t), k)))).body).toMatchObject({ stored: 10 });
    await gps({ rawRetentionDays: 30 });
    await retention();
    const was = await figures(d);
    await gps({ rawRetentionDays: 90 });
    expect((await upload(twelve(d))).body).toMatchObject({ stored: 12 });
    await gps({ rawRetentionDays: 30 });
    await night();
    expect(await figures(d)).toEqual(was);
  });

  it('R4 the mark: set with the deletion only; an UPDATE of a final row fails with a clear error, but for the night job (left as it was) and a correction by the owner', async () => {
    const d = addDays(today(), -47);
    await workedDay(d);
    // a day inside the cut is not touched by retention, and its summary is not final
    await retention();
    expect((await summary(d))?.rawDeletedAt).toBeNull();
    await gps({ rawRetentionDays: 30 });
    await retention();
    const s = (await summary(d))!;
    expect(s.rawDeletedAt).not.toBeNull();
    const app = h.app.get(PrismaService);
    const change = (pre: string | null) =>
      app.withTenant(T, async (tx) => {
        if (pre) await tx.$executeRawUnsafe(pre);
        return tx.$executeRaw`
          UPDATE location_daily_summaries SET samples = 0, distance_km = 0, raw_deleted_at = NULL WHERE id = ${s.id}::uuid`;
      });
    // B3d review: an update of a final row is an error that says why and how to correct it
    await expect(change(null)).rejects.toThrow(/the summary is final/);
    // the app role cannot correct, even with the owner's setting
    await expect(change(`SET LOCAL app.summary_correction = 'on'`)).rejects.toThrow(/the summary is final/);
    // the night job's setting: the row stays as it was, the mark included (the trigger writes the old row back)
    await change(`SELECT set_config('app.summary_final', 'keep', true)`);
    expect(await summary(d)).toEqual(s);
    // the night job's own path: a queue row for the day changes nothing either
    await dirty(d);
    await night();
    expect(await summary(d)).toEqual(s);
    // the documented correction by the owner of the table (migration 20270213800000): one transaction with the setting
    const fixed = await h.owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.summary_correction', 'on', true)`;
      return tx.$executeRaw`UPDATE location_daily_summaries SET samples = samples + 1 WHERE id = ${s.id}::uuid`;
    });
    expect(fixed).toBe(1);
    expect(await summary(d)).toEqual({ ...s, samples: s.samples + 1 });
    // without the setting the owner gets the error too
    await expect(
      h.owner.$executeRaw`UPDATE location_daily_summaries SET samples = 0 WHERE id = ${s.id}::uuid`,
    ).rejects.toThrow(/the summary is final/);
  });
});
