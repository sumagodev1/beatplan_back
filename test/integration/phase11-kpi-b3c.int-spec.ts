import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { FactsReader } from '../../src/insights/facts/facts-reader.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import type { StepTx } from '../../src/jobs/tenant-steps.job.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { TrackingAdminService } from '../../src/tracking/tracking-admin.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);

/** B3c (PHASE11_CONTRACT §2.4, §2.6 v2.3): sources of attendance, tasks, approvals, GPS and claims. */
describeDb('Phase 11 B3c — late positions, today, sources', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let T: string;
  let job: InsightsFactsJob;
  let c: pg.Client;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'B3C');
    T = A.tenantId;
    job = h.app.get(InsightsFactsJob);
    c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    // the person counts from long ago (first working day = the later of joining and creation day, P11-B3C1)
    await h.owner.user.update({ where: { id: A.userId }, data: { createdAt: new Date('2020-01-01T00:00:00Z') } });
    await job.runTenant(T, { day: A.today, hhmm: '00:10', only: ['partitions', 'rollover', 'marks'] });
  }, 120_000);
  afterAll(async () => {
    await c?.end();
    await h?.close();
  });

  /**
   * A batch of positions as the upload stores it: samples carrying the batch id and the batch row (its trigger marks
   * the days of the batch's own samples, B3c review round).
   */
  const batch = async (db: pg.Client, userId: string, day: IsoDay, from: string, n: number) => {
    const t0 = new Date(`${day}T${from}:00+05:30`).getTime();
    const at = Array.from({ length: n }, (_x, k) => new Date(t0 + k * 5 * 60_000));
    const id = randomUUID();
    await db.query(
      `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m, batch_id)
       SELECT gen_random_uuid(), $1, $2, t, $3::date, 18.52 + k * 0.001, 73.85, 10, $5
         FROM unnest($4::timestamptz[]) WITH ORDINALITY AS x(t, k)`,
      [T, userId, day, at, id],
    );
    await db.query(
      `INSERT INTO tracking_batches (tenant_id, user_id, batch_id, received, stored, first_sample_at, last_sample_at)
       VALUES ($1, $2, $3, $4, $4, $5, $6)`,
      [T, userId, id, n, at[0], at[n - 1]],
    );
  };

  it.each([
    ['yesterday (the night summary of its own day)', -1],
    ['3 days ago (a late upload queued for the summary)', -3],
  ])(
    'late positions, %s: a batch that commits while its day is summarized is not lost (the mark carries it)',
    async (_n, back) => {
      const day = addDays(A.today, back);
      const u = A.userId;
      await batch(c, u, day, '09:00', 6);
      const admin = h.app.get(TrackingAdminService);
      const real = admin.tracksOf.bind(admin);
      let once = true;
      const spy = vi.spyOn(admin, 'tracksOf').mockImplementation(async (...a) => {
        const r = await real(...a);
        if (once) {
          once = false;
          // between reading the samples and deleting the summary queue row: a second batch of the same day commits
          const other = new pg.Client({ connectionString: inject('ownerUrl') });
          await other.connect();
          await batch(other, u, day, '12:00', 4);
          await other.end();
        }
        return r;
      });
      try {
        // the Phase 9 summary job makes the day's summary from the first batch and empties the queue of the day
        await admin.summarizeChunks((fn) => h.app.get(PrismaService).withTenant(T, fn), T, day);
      } finally {
        spy.mockRestore();
      }
      const summary = () =>
        h.owner.locationDailySummary.findFirstOrThrow({ where: { tenantId: T, userId: u, date: D(day) } });
      expect((await summary()).samples).toBe(6);
      expect(await h.owner.$queryRaw`SELECT 1 FROM location_summary_dirty WHERE user_id = ${u}::uuid`).toEqual([]);
      // the second batch's mark is still there: the facts job makes the summary again, then the fact
      const r = await job.runTenant(T, { day: A.today, hhmm: '10:00', only: ['marks'] });
      expect(r.stepsFailed ?? 0).toBe(0);
      expect((await summary()).samples).toBe(10);
      const fact = await h.owner.kpiDailyFact.findFirstOrThrow({
        where: { tenantId: T, userId: u, date: D(day), edition: 'LIVE' },
      });
      expect(Number(fact.distanceKm)).toBe(Number((await summary()).distanceKm.toFixed(3)));
      expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
    },
  );

  it('positions that arrive 6 days late change distance and minutes; the summary is made by the job; the marks rest', async () => {
    const day = addDays(A.today, -6);
    const u = A.userId;
    await h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        userId: u,
        date: D(day),
        checkInAt: new Date(`${day}T09:00:00+05:30`),
        checkOutAt: new Date(`${day}T17:00:00+05:30`),
        source: 'SYNC',
      },
    });
    await job.runTenant(T, { day: A.today, hhmm: '10:00', only: ['marks'] });
    const fact = () =>
      h.owner.kpiDailyFact.findFirstOrThrow({ where: { tenantId: T, userId: u, date: D(day), edition: 'LIVE' } });
    const before = await fact();
    expect([Number(before.distanceKm), before.expectedMinutes, before.trackedMinutes]).toEqual([0, 480, 0]);
    // six days later the phone sends the day's positions: no summary yet, a mark for the day
    await batch(c, u, day, '09:00', 12);
    expect(await h.owner.locationDailySummary.count({ where: { tenantId: T, userId: u, date: D(day) } })).toBe(0);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T, userId: u, date: D(day) } })).toBeGreaterThan(0);
    await job.runTenant(T, { day: A.today, hhmm: '10:15', only: ['marks'] });
    const s = await h.owner.locationDailySummary.findFirstOrThrow({ where: { tenantId: T, userId: u, date: D(day) } });
    expect(s.samples).toBe(12);
    const after = await fact();
    expect(Number(after.distanceKm)).toBe(Number(s.distanceKm.toFixed(3)));
    expect(Number(after.distanceKm)).toBeGreaterThan(0);
    expect(after.trackedMinutes).toBeGreaterThan(0);
    // the marks come to rest: nothing left, and another run writes nothing
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
    expect(await h.owner.$queryRaw`SELECT 1 FROM location_summary_dirty WHERE user_id = ${u}::uuid`).toEqual([]);
    expect((await job.runTenant(T, { day: A.today, hhmm: '10:30', only: ['marks'] })).factDays ?? 0).toBe(0);
  });

  /** Facts of these days for the person, calculated by the job (marks step only). */
  const factsOf = async (userId: string, days: IsoDay[], hhmm = '10:00') => {
    await h.owner.kpiDirtyMark.createMany({
      data: days.map((d) => ({ tenantId: T, userId, date: D(d), reason: 'test' })),
    });
    await job.runTenant(T, { day: A.today, hhmm, only: ['marks'] });
  };
  const read = (userId: string, from: IsoDay, to: IsoDay, m: string[]) =>
    h.app.get(PrismaService).withTenant(T, async (tx) => {
      const r = await h.app.get(FactsReader).daily(tx, { kind: 'USER', ids: [userId] }, from, to, m);
      return r.rows.get(userId)!;
    });

  it('a period with ONE day whose minutes retention deleted (NULL) reads null, not the sum of the others (§2.6)', async () => {
    const [d1, d2] = [addDays(A.today, -30), addDays(A.today, -29)];
    await factsOf(A.userId, [d1, d2]);
    await h.owner.kpiDailyFact.updateMany({
      where: { tenantId: T, userId: A.userId, date: D(d1), edition: 'LIVE' },
      data: { expectedMinutes: null, trackedMinutes: null },
    });
    await h.owner.kpiDailyFact.updateMany({
      where: { tenantId: T, userId: A.userId, date: D(d2), edition: 'LIVE' },
      data: { expectedMinutes: 240, trackedMinutes: 80 },
    });
    expect(await read(A.userId, d2, d2, ['expected_minutes', 'tracked_minutes'])).toEqual({
      expected_minutes: '240',
      tracked_minutes: '80',
    });
    expect(await read(A.userId, d1, d2, ['expected_minutes', 'tracked_minutes', 'distance_km'])).toEqual({
      expected_minutes: null,
      tracked_minutes: null,
      distance_km: '0.000',
    });
    // without any row: 0
    const nobody = randomUUID();
    expect(await read(nobody, d1, d2, ['expected_minutes'])).toEqual({ expected_minutes: '0' });
  });

  const checkIn = (userId: string, day: IsoDay, from = '09:00', to = '17:00') =>
    h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        userId,
        date: D(day),
        checkInAt: new Date(`${day}T${from}:00+05:30`),
        checkOutAt: new Date(`${day}T${to}:00+05:30`),
        source: 'SYNC',
      },
    });
  const factOf = (userId: string, day: IsoDay) =>
    h.owner.kpiDailyFact.findFirstOrThrow({ where: { tenantId: T, userId, date: D(day), edition: 'LIVE' } });

  it('200 days ago without a summary: distance 0 (from the summaries), minutes NULL (raw positions deleted)', async () => {
    const day = addDays(A.today, -200);
    await checkIn(A.userId, day);
    await factsOf(A.userId, [day]);
    const f = await factOf(A.userId, day);
    expect([f.distanceKm === null ? null : Number(f.distanceKm), f.expectedMinutes, f.trackedMinutes]).toEqual([
      0,
      null,
      null,
    ]);
  });

  it('day = today - 90 with positions is calculated (the retention job keeps it); today - 91 is not', async () => {
    const keep = addDays(A.today, -90);
    const gone = addDays(A.today, -91);
    await h.owner.$executeRaw`SELECT ensure_location_partitions(${addDays(gone, -31)}::date, 4)`;
    for (const d of [keep, gone]) {
      await checkIn(A.userId, d);
      await batch(c, A.userId, d, '09:00', 6);
    }
    await job.runTenant(T, { day: A.today, hhmm: '10:00', only: ['marks'] });
    const k = await factOf(A.userId, keep);
    expect(k.expectedMinutes).toBe(480);
    expect(k.trackedMinutes).toBeGreaterThan(0);
    const g = await factOf(A.userId, gone);
    expect([g.expectedMinutes, g.trackedMinutes]).toEqual([null, null]);
  });

  const ist = (day: IsoDay, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
  const at = (hhmm: string, only = ['today', 'marks']) =>
    job.runTenant(T, { day: A.today, hhmm, now: ist(A.today, hhmm), only });

  it('today: an open task due 18:00 counts 0 at 10:00 and 1 at 18:05 without any data change (the 15-minute step)', async () => {
    const u = A.userId;
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'task', isPublished: true },
    });
    const states = (w.definition as { states: { code: string; category: string }[] }).states;
    await h.owner.task.create({
      data: {
        tenantId: T,
        id: randomUUID(),
        batchId: randomUUID(),
        title: 'due at six',
        categoryCode: 'GENERAL',
        dueAt: ist(A.today, '18:00'),
        assigneeUserId: u,
        status: states.find((x) => x.category === 'OPEN')!.code,
        workflowVersion: w.version,
      },
    });
    await at('10:00');
    expect((await factOf(u, A.today)).tasksDue).toBe(0);
    // nothing changes in the data; the step marks the assignee once due_at has passed
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
    const r = await at('18:05');
    expect(r.todayMarks).toBeGreaterThanOrEqual(1);
    expect((await factOf(u, A.today)).tasksDue).toBe(1);
  });

  it('today: a batch that commits while today is calculated is in the next run (nothing is deleted)', async () => {
    const u = A.userId;
    await h.owner.attendanceDay.deleteMany({ where: { tenantId: T, userId: u, date: D(A.today) } });
    await h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        userId: u,
        date: D(A.today),
        checkInAt: ist(A.today, '09:00'),
        source: 'SYNC',
      },
    });
    await batch(c, u, A.today, '09:00', 6);
    const admin = h.app.get(TrackingAdminService);
    const real = admin.tracksOf.bind(admin);
    let once = true;
    const spy = vi.spyOn(admin, 'tracksOf').mockImplementation(async (...a) => {
      const r = await real(...a);
      if (once) {
        once = false;
        const other = new pg.Client({ connectionString: inject('ownerUrl') });
        await other.connect();
        await batch(other, u, A.today, '09:35', 4);
        await other.end();
      }
      return r;
    });
    try {
      await at('10:00');
    } finally {
      spy.mockRestore();
    }
    const first = await factOf(u, A.today);
    expect(first.trackedMinutes).toBeGreaterThan(0);
    await at('10:15');
    const next = await factOf(u, A.today);
    expect(Number(next.distanceKm)).toBeGreaterThan(Number(first.distanceKm));
    expect(next.trackedMinutes!).toBeGreaterThan(first.trackedMinutes!);
    expect(next.expectedMinutes).toBe(75);
  });

  it('(decided e) the first working day is the later of joining date and creation day (organization time)', async () => {
    const u = A.userId;
    const d = addDays(A.today, -50);
    const days = Array.from({ length: 7 }, (_x, i) => addDays(d, i - 1));
    const wd = async () => {
      await factsOf(u, days);
      const rows = await h.owner.kpiDailyFact.findMany({
        where: { tenantId: T, userId: u, edition: 'LIVE', date: { in: days.map(D) } },
        orderBy: { date: 'asc' },
      });
      return rows.map((r) => Number(r.workingDay));
    };
    const setPerson = async (createdAt: Date, joining: IsoDay | null) => {
      await h.owner.user.update({ where: { id: u }, data: { createdAt } });
      await h.owner.employeeProfile.updateMany({
        where: { userId: u },
        data: { joiningDate: joining ? D(joining) : null },
      });
    };
    const before = await h.owner.user.findUniqueOrThrow({ where: { id: u } });
    const profile = await h.owner.employeeProfile.findFirst({ where: { userId: u } });
    try {
      await setPerson(new Date('2020-01-01T00:00:00Z'), null);
      const all = await wd();
      expect(all.some((x) => x === 1)).toBe(true);
      const from = (first: IsoDay) => all.map((x, i) => (days[i]! >= first ? x : 0));
      // created 20:00 UTC on d = 01:30 on d + 1 in Asia/Kolkata (near midnight in UTC); joined five days earlier
      await setPerson(new Date(`${d}T20:00:00Z`), addDays(d, -5));
      expect(await wd()).toEqual(from(addDays(d, 1)));
      // joined after the creation day: the joining date
      await setPerson(new Date(`${d}T20:00:00Z`), addDays(d, 3));
      expect(await wd()).toEqual(from(addDays(d, 3)));
      // without a joining date: the creation day
      if (profile) {
        await setPerson(new Date(`${d}T20:00:00Z`), null);
        expect(await wd()).toEqual(from(addDays(d, 1)));
      }
    } finally {
      await setPerson(before.createdAt, profile?.joiningDate ? profile.joiningDate.toISOString().slice(0, 10) : null);
    }
  });

  /** A past day on which the person counts as working (so a change of the calendar can make it 0). */
  const workingDayOf = async (u: string, back: number[]) => {
    const days = back.map((b) => addDays(A.today, b));
    await factsOf(u, days);
    for (const d of days) if (Number((await factOf(u, d)).workingDay) === 1) return d;
    throw new Error('no working day');
  };
  const wd = async (u: string, d: IsoDay) => Number((await factOf(u, d)).workingDay);
  const runAll = async () => {
    for (let i = 0; i < 3; i++) await job.runTenant(T, { day: A.today, hhmm: '10:00', only: ['marks'] });
  };

  it('a holiday entered for a past day: one range mark (not one per person), the day becomes 0 without a change in the register; deleted: 1 again', async () => {
    const u = A.userId;
    const d = await workingDayOf(u, [-33, -32, -31]);
    const ranges = await h.owner.kpiRangeMark.count({ where: { tenantId: T } });
    const fresh = await h.owner.kpiDirtyMark.count({ where: { tenantId: T } });
    const hol = await h.owner.holiday.create({
      data: { tenantId: T, date: D(d), name: 'late holiday', typeCode: 'NATIONAL' },
    });
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: T } })).toBe(ranges + 1);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(fresh);
    await runAll();
    expect(await wd(u, d)).toBe(0);
    await h.owner.holiday.update({ where: { id: hol.id }, data: { deletedAt: new Date() } });
    await runAll();
    expect(await wd(u, d)).toBe(1);
  });

  it('a weekly off and a new default calendar for past days change the figures; the marks come to rest', async () => {
    const u = A.userId;
    const d = await workingDayOf(u, [-26, -25, -24]);
    const cal = await h.owner.calendar.findFirstOrThrow({ where: { tenantId: T, isDefault: true, deletedAt: null } });
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay() || 7;
    const wo = await h.owner.weeklyOff.create({
      data: { tenantId: T, calendarId: cal.id, weekday: dow, effectiveFrom: D(addDays(d, -3)) },
    });
    await runAll();
    expect(await wd(u, d)).toBe(0);
    await h.owner.weeklyOff.delete({ where: { id: wo.id } });
    await runAll();
    expect(await wd(u, d)).toBe(1);
    // a new default calendar from a past day: its weekly offs count from that day
    const other = await h.owner.calendar.create({ data: { tenantId: T, code: `KPI-${dow}`, name: 'other' } });
    await h.owner.weeklyOff.create({ data: { tenantId: T, calendarId: other.id, weekday: dow } });
    await runAll();
    expect(await wd(u, d)).toBe(1);
    const period = await h.owner.defaultCalendarPeriod.create({
      data: { tenantId: T, calendarId: other.id, effectiveFrom: D(addDays(d, -1)) },
    });
    await runAll();
    expect(await wd(u, d)).toBe(0);
    await h.owner.defaultCalendarPeriod.delete({ where: { id: period.id } });
    await runAll();
    expect(await wd(u, d)).toBe(1);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: T } })).toBe(0);
  });

  it('days the organization was suspended as a whole are no working days; days suspended in part count (§2.4)', async () => {
    const u = A.userId;
    const days = [-19, -18, -17, -16, -15].map((b) => addDays(A.today, b));
    await factsOf(u, days);
    const base = [];
    for (const d of days) base.push(await wd(u, d));
    expect(base[1]! + base[2]!).toBeGreaterThan(0);
    const [d0, , , d3] = days as [IsoDay, IsoDay, IsoDay, IsoDay, IsoDay];
    const ranges = await h.owner.kpiRangeMark.count({ where: { tenantId: T } });
    // suspended at 10:00 on d0, active again at 15:00 on d3 (organization time): d1 and d2 suspended as a whole
    await h.owner.tenantStatusHistory.create({
      data: {
        tenantId: T,
        fromStatus: 'ACTIVE',
        toStatus: 'SUSPENDED',
        action: 'SUSPEND',
        actorType: 'SYSTEM',
        createdAt: ist(d0, '10:00'),
      },
    });
    await h.owner.tenantStatusHistory.create({
      data: {
        tenantId: T,
        fromStatus: 'SUSPENDED',
        toStatus: 'ACTIVE',
        action: 'REACTIVATE',
        actorType: 'SYSTEM',
        createdAt: ist(d3, '15:00'),
      },
    });
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: T } })).toBe(ranges + 2);
    await runAll();
    const got = [];
    for (const d of days) got.push(await wd(u, d));
    expect(got).toEqual(base.map((x, i) => (i === 1 || i === 2 ? 0 : x)));
  });

  it('P11-K69: every status in which nobody can check in makes no working day — expired mid-week, active again, suspended', async () => {
    const u = A.userId;
    const days = [-33, -32, -31, -30, -29, -28, -27].map((b) => addDays(A.today, b));
    await factsOf(u, days);
    const base = [];
    for (const d of days) base.push(await wd(u, d));
    expect(base[1]! + base[5]!).toBeGreaterThan(0);
    const [d0, , d2, , d4, , d6] = days;
    const status = (from: 'ACTIVE' | 'EXPIRED' | 'SUSPENDED', to: 'ACTIVE' | 'EXPIRED' | 'SUSPENDED', at: Date) =>
      h.owner.tenantStatusHistory.create({
        data: { tenantId: T, fromStatus: from, toStatus: to, action: 'TEST', actorType: 'SYSTEM', createdAt: at },
      });
    // expired at 10:00 on d0, active again at 15:00 on d2, suspended at 08:00 on d4, active again at 12:00 on d6:
    // d1 and d5 had no moment in which anybody could check in
    await status('ACTIVE', 'EXPIRED', ist(d0!, '10:00'));
    await status('EXPIRED', 'ACTIVE', ist(d2!, '15:00'));
    await status('ACTIVE', 'SUSPENDED', ist(d4!, '08:00'));
    await status('SUSPENDED', 'ACTIVE', ist(d6!, '12:00'));
    await runAll();
    const got = [];
    for (const d of days) got.push(await wd(u, d));
    expect(got).toEqual(base.map((x, i) => (i === 1 || i === 5 ? 0 : x)));
  });

  it('kpi_range_mark() cannot be called by the API role: organization A cannot make it mark B; a holiday of B cannot be written from A', async () => {
    const B = await seedTestTenant(h, 'B3CB');
    const before = await h.owner.kpiRangeMark.count({ where: { tenantId: B.tenantId } });
    const app = new pg.Client({ connectionString: inject('appUrl') });
    await app.connect();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [T]);
      await expect(
        app.query(`SELECT kpi_range_mark($1::uuid, CURRENT_DATE - 3, CURRENT_DATE, 'attack')`, [B.tenantId]),
      ).rejects.toThrow(/permission denied/);
      await app.query('ROLLBACK');
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [T]);
      await expect(
        app.query(
          `INSERT INTO holidays (id, tenant_id, date, name, type_code) VALUES (gen_random_uuid(), $1, CURRENT_DATE - 3, 'x', 'NATIONAL')`,
          [B.tenantId],
        ),
      ).rejects.toThrow(/row-level security/);
      await app.query('ROLLBACK');
    } finally {
      await app.end();
    }
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: B.tenantId } })).toBe(before);
  });

  it('review W2: one run goes on expanding ranges while the marks are done and budget is left', async () => {
    const svc = h.app.get(FactsService);
    const keep = { ...svc.ranges };
    const u = A.userId;
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: T } });
    // 120 days of one person; slices of 10 person-days, no new slice while 20 are open
    await h.owner.kpiRangeMark.create({
      data: {
        tenantId: T,
        userId: u,
        fromDay: D(addDays(A.today, -130)),
        toDay: D(addDays(A.today, -11)),
        onlyStored: false,
        reason: 'test',
      },
    });
    Object.assign(svc.ranges, { chunk: 10, backlog: 20 });
    try {
      const r = await job.runTenant(T, { day: A.today, hhmm: '10:00', only: ['marks'] });
      expect(r.factDays).toBe(120);
    } finally {
      Object.assign(svc.ranges, keep);
    }
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: T } })).toBe(0);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
  });

  it('parallel period calculations without the job lock: the block of customers without a person never ends in 23505', async () => {
    const end = addDays(A.today, -200);
    const pp = await h.owner.planningPeriod.create({
      data: { tenantId: T, kind: 'WEEK', startDate: D(addDays(end, -6)), endDate: D(end) },
    });
    await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        name: 'Nobody shop',
        status: 'ACTIVE',
        visitEveryDays: 7,
        createdAt: D('2026-01-01'),
      },
    });
    const svc = h.app.get(PeriodFactsService);
    const period = { id: pp.id, kind: 'WEEK', start: addDays(end, -6), end };
    const r = await Promise.allSettled(
      Array.from({ length: 30 }, () =>
        h.app.get(PrismaService).withTenant(T, (tx) => svc.writeBlock(tx, T, period as never, end, null, false)),
      ),
    );
    expect(r.filter((x) => x.status === 'rejected').map((x) => String(x.reason))).toEqual([]);
    expect(await h.owner.kpiPeriodFact.count({ where: { periodId: pp.id, userId: null, edition: 'LIVE' } })).toBe(1);
  });

  it('review should: a marked period that has not begun is not calculated; its marks are removed', async () => {
    const start = addDays(A.today, 30);
    const pp = await h.owner.planningPeriod.create({
      data: { tenantId: T, kind: 'WEEK', startDate: D(start), endDate: D(addDays(start, 6)) },
    });
    await h.owner.kpiPeriodMark.create({ data: { tenantId: T, periodId: pp.id } });
    await job.runTenant(T, { day: A.today, hhmm: '10:00', only: ['period'] });
    expect(await h.owner.kpiPeriodFact.count({ where: { periodId: pp.id } })).toBe(0);
    expect(await h.owner.kpiPeriodMark.count({ where: { periodId: pp.id } })).toBe(0);
  });

  it('review should: a request with more than 500 marked person-days answers the stored value with asOf', async () => {
    const svc = h.app.get(FactsService);
    const u = A.userId;
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    const days = Array.from({ length: 501 }, (_x, i) => addDays(A.today, -1 - (i % 380)));
    await h.owner.kpiDirtyMark.createMany({
      data: days.map((d) => ({ tenantId: T, userId: u, date: D(d), reason: 'test' })),
    });
    const r = await svc.refresh(T, [u], A.today);
    expect(r.fresh).toBe(false);
    expect(r.fresh === false && r.asOf).toBeInstanceOf(Date);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(501);
    // within the limit the request calculates them itself
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T, date: { lt: D(addDays(A.today, -10)) } } });
    expect(await svc.refresh(T, [u], A.today)).toEqual({ fresh: true });
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T } })).toBe(0);
  });

  it('review should: a time zone change marks the stored days also when the functions belong to an owner without BYPASSRLS', async () => {
    // everything in one transaction that is rolled back: a role like a managed database's owner (no superuser, no
    // BYPASSRLS) owns kpi_mark_all_stored; the platform changes the time zone without an organization setting
    await c.query('BEGIN');
    try {
      await c.query(`SET LOCAL statement_timeout = '30s'`);
      await c.query('CREATE ROLE kpi_owner_nobypass NOLOGIN NOSUPERUSER NOBYPASSRLS');
      await c.query('GRANT USAGE ON SCHEMA public TO kpi_owner_nobypass');
      await c.query('GRANT SELECT ON kpi_daily_facts, planning_periods, tenants TO kpi_owner_nobypass');
      await c.query('GRANT INSERT ON kpi_range_marks TO kpi_owner_nobypass');
      await c.query('ALTER FUNCTION kpi_mark_all_stored(UUID, TEXT) OWNER TO kpi_owner_nobypass');
      await c.query(`SELECT set_config('app.current_tenant_id', '', true)`);
      const before = Number(
        (await c.query(`SELECT count(*) AS n FROM kpi_range_marks WHERE tenant_id = $1 AND reason = 'timezone'`, [T]))
          .rows[0].n,
      );
      await c.query(`UPDATE tenants SET timezone = 'Asia/Dubai' WHERE id = $1`, [T]);
      const after = Number(
        (await c.query(`SELECT count(*) AS n FROM kpi_range_marks WHERE tenant_id = $1 AND reason = 'timezone'`, [T]))
          .rows[0].n,
      );
      expect(after).toBeGreaterThan(before);
      // the caller's (empty) setting is back
      expect((await c.query(`SELECT current_setting('app.current_tenant_id', true) AS s`)).rows[0].s).toBe('');
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('review should: the customers without a person are read in slices of customer ids, with the same counts', async () => {
    const end = addDays(A.today, -3);
    const pp = await h.owner.planningPeriod.create({
      data: { tenantId: T, kind: 'WEEK', startDate: D(addDays(end, -6)), endDate: D(end) },
    });
    for (let i = 0; i < 4; i++)
      await h.owner.customer.create({
        data: {
          id: randomUUID(),
          tenantId: T,
          name: `Nobody ${i}`,
          status: 'ACTIVE',
          visitEveryDays: i === 3 ? null : 7,
          createdAt: D('2026-01-01'),
        },
      });
    const svc = h.app.get(PeriodFactsService);
    const period = { id: pp.id, kind: 'WEEK', start: addDays(end, -6), end };
    const inTx: StepTx = (fn) => h.app.get(PrismaService).withTenant(T, fn);
    const rows = async () =>
      (
        await h.owner.kpiPeriodFact.findMany({
          where: { periodId: pp.id, userId: null, edition: 'LIVE' },
          orderBy: { customerTerritoryNodeId: 'asc' },
        })
      ).map((r) => [r.customerTerritoryNodeId, r.coverageDue, r.coverageVisited, r.coveragePlanned, r.noFrequency]);
    await svc.writeNobody(inTx, T, period, end, false);
    const whole = await rows();
    expect(whole.reduce((a, r) => a + Number(r[1]), 0)).toBeGreaterThanOrEqual(3);
    const keep = svc.nobodySlice;
    svc.nobodySlice = 1;
    try {
      await svc.writeNobody(inTx, T, period, end, false);
    } finally {
      svc.nobodySlice = keep;
    }
    expect(await rows()).toEqual(whole);
  });

  it('review should: two sessions that create the same new partitions at once both succeed', async () => {
    // a month ahead that no step has created (the function accepts at most 12 months ahead, B3c audit S5): 12 sessions
    // of the API role at the same moment
    const first = new Date();
    first.setUTCDate(1);
    first.setUTCMonth(first.getUTCMonth() + 8);
    const months = [0, 1, 2].map((k) => {
      const m = new Date(first);
      m.setUTCMonth(m.getUTCMonth() + k);
      return `kpi_daily_facts_p${m.toISOString().slice(0, 7).replace('-', '')}`;
    });
    const clients = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const x = new pg.Client({ connectionString: inject('appUrl') });
        await x.connect();
        await x.query(`SET statement_timeout = '30s'`);
        return x;
      }),
    );
    try {
      const r = await Promise.allSettled(
        clients.map((x) =>
          x.query(`SELECT ensure_kpi_fact_partitions($1::date, 3) AS n`, [first.toISOString().slice(0, 10)]),
        ),
      );
      expect(r.filter((x) => x.status === 'rejected').map((x) => String(x.reason))).toEqual([]);
      const made = r.map((x) => Number((x as PromiseFulfilledResult<pg.QueryResult<{ n: number }>>).value.rows[0]!.n));
      expect(made.reduce((a, b) => a + b, 0)).toBe(3);
    } finally {
      await Promise.all(clients.map((x) => x.end()));
    }
    const [t] = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_class WHERE relname = ANY(${months})`;
    expect(Number(t!.n)).toBe(3);
  });
});
