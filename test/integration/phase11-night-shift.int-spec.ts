import { randomUUID } from 'node:crypto';
import { AttendanceService } from '../../src/attendance/attendance.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { localInstant } from '../../src/attendance/attendance-rules.js';
import { addDays, dayToDate } from '../../src/common/dates.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { TrackingAdminService } from '../../src/tracking/tracking-admin.service.js';
import { TrackingService } from '../../src/tracking/tracking.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  DEMO_PASSWORD,
} from '../support/harness.js';

const api = '/api/v1';
const TZ = 'Asia/Kolkata';
/** An open shift is closed so long after its end (policy `lateGraceMin`, default). */
const GRACE = 15;
const addMin = (d: Date, min: number) => new Date(d.getTime() + min * 60_000);
type Res = { stored: number; dropped: Record<string, number> };

/**
 * P11-B182: a shift counts as one day. SAT is a working day, SUN the weekly off, MON a working day (moved so that all
 * three lie in the past, whenever the suite runs).
 */
describeDb('Phase 11 — a night shift counts as one day', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let phone: Session;
  let SAT = '';
  let SUN = '';
  let MON = '';
  const at = (day: string, hhmm: string) => localInstant(day, hhmm, TZ);

  const setGps = async (gps: Record<string, unknown>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Prisma.InputJsonObject>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: { ...pd, gps: { ...(pd.gps ?? {}), ...(gps as Prisma.InputJsonObject) } },
        configVersion: { increment: 1 },
      },
    });
    const c = (await h.http().get(`${api}/mobile/tracking/config`).set(phone.headers).expect(200)).body.data as {
      consent: { disclosureVersion: string; policyHash: string };
    };
    await h
      .http()
      .post(`${api}/mobile/tracking/consent`)
      .set({ ...phone.headers, 'Idempotency-Key': randomUUID() })
      .send({ disclosureVersion: c.consent.disclosureVersion, policyHash: c.consent.policyHash })
      .expect(200);
  };
  const NIGHT = { workWindowOnly: true, trackingStart: '22:00', trackingEnd: '06:00' };
  const NONE = { workWindowOnly: false };
  const attend = (day: string, from: Date, to: Date | null, expectedEnd: Date | null = null) =>
    h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId: A.userId,
        date: dayToDate(day),
        checkInAt: from,
        checkOutAt: to,
        expectedEnd,
        source: 'SYNC',
      },
    });
  /** Sends one position for each moment; answers which were kept, as `<day of the row> HH:MM`. */
  let n = 0;
  const kept = async (...times: Date[]): Promise<string[]> => {
    const batchId = randomUUID();
    const r = (
      await h
        .http()
        .post(`${api}/mobile/tracking/batches`)
        .set({ ...phone.headers, 'Idempotency-Key': batchId })
        .send({
          batchId,
          deviceTime: new Date().toISOString(),
          samples: times.map((t) => ({
            recordedAt: t.toISOString(),
            lat: 19.99 + ++n / 1000,
            lng: 73.78,
            accuracyM: 8,
          })),
        })
        .expect(200)
    ).body.data as Res;
    const rows = await h.owner.$queryRaw<{ x: string }[]>`
      SELECT recorded_on::text || ' ' || to_char(recorded_at AT TIME ZONE ${TZ}, 'HH24:MI') AS x FROM location_samples
       WHERE tenant_id = ${A.tenantId}::uuid AND batch_id = ${batchId} ORDER BY recorded_at`;
    expect(r.stored).toBe(rows.length);
    expect(r.dropped.outsideWorkWindow).toBe(times.length - rows.length);
    return rows.map((x) => x.x);
  };
  const said = async (now: Date) => {
    const c = await h.app
      .get(PrismaService)
      .withTenant(A.tenantId, (tx) => h.app.get(TrackingService).configIn(tx, A.tenantId, A.userId, now));
    return [c.active, c.inactiveReason, c.decidedBy?.date, c.decidedBy?.trackingDay, c.decidedBy?.until ?? null];
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'NSH');
    phone = await login(h, A.code);
    [SAT, SUN, MON] = [-4, -3, -2].map((d) => addDays(A.today, d)) as [string, string, string];
    const weekday = dayToDate(SUN).getUTCDay() || 7;
    const { count } = await h.owner.weeklyOff.updateMany({ where: { tenantId: A.tenantId }, data: { weekday } });
    expect(count).toBeGreaterThan(0);
  });
  const clean = async () => {
    await h.owner.attendanceDay.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.$executeRaw`DELETE FROM location_samples WHERE tenant_id = ${A.tenantId}::uuid`;
    await h.owner.locationLatest.deleteMany({ where: { tenantId: A.tenantId } });
  };
  beforeEach(clean);
  afterAll(async () => h?.close());

  it('hours over midnight: a shift from a working day into the weekly off is kept to its end, nothing around it', async () => {
    await setGps(NIGHT);
    await attend(SAT, at(SAT, '21:50'), at(SUN, '06:30'), at(SUN, '06:00'));
    expect(
      await kept(
        at(SAT, '21:55'),
        at(SAT, '23:00'),
        at(SUN, '02:00'),
        at(SUN, '05:59'),
        at(SUN, '06:10'),
        at(SUN, '23:00'),
      ),
    ).toEqual([`${SAT} 23:00`, `${SUN} 02:00`, `${SUN} 05:59`]);
    const closing = addMin(at(SUN, '06:00'), GRACE).toISOString();
    expect(await said(at(SAT, '23:00'))).toEqual([true, null, SAT, true, closing]);
    expect(await said(at(SUN, '02:00'))).toEqual([true, null, SAT, true, closing]);
    expect(await said(at(SUN, '12:00'))).toEqual([false, 'NOT_TRACKING_DAY', SUN, false, null]);
  });

  it('checked out in the night: nothing of the weekly off after it', async () => {
    await setGps(NIGHT);
    await attend(SAT, at(SAT, '21:50'), at(SUN, '01:00'), at(SUN, '06:00'));
    expect(await kept(at(SUN, '00:59'), at(SUN, '01:01'), at(SUN, '03:00'))).toEqual([`${SUN} 00:59`]);
    expect(await said(at(SUN, '03:00'))).toEqual([false, 'NOT_TRACKING_DAY', SUN, false, null]);
  });

  it.each([
    ['hours over midnight', NIGHT],
    ['no hours', NONE],
  ])('check-out forgotten (%s): until the automatic closing at most, before the job and after it', async (_n, gps) => {
    await setGps(gps);
    // no shift: closed after a full day of 8 hours, at 06:00
    const day = await attend(SAT, at(SAT, '22:00'), null);
    const before = [`${SUN} 04:00`, `${SUN} 05:58`];
    expect(
      await kept(at(SUN, '04:00'), at(SUN, '05:58'), at(SUN, '06:01'), at(SUN, '11:00'), at(SUN, '22:30')),
    ).toEqual(before);
    expect(await said(at(SUN, '11:00'))).toEqual([
      false,
      'NOT_TRACKING_DAY',
      SUN,
      false,
      gps === NONE ? at(SUN, '06:00').toISOString() : null,
    ]);
    const closed = await h.app
      .get(PrismaService)
      .withTenant(A.tenantId, (tx) => h.app.get(AttendanceService).autoCheckout(tx, A.tenantId, at(SUN, '11:05')));
    expect(closed).toBe(1);
    expect((await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: day.id } })).checkOutAt).toEqual(
      at(SUN, '06:00'),
    );
    expect(await kept(at(SUN, '04:01'), at(SUN, '06:02'), at(SUN, '11:01'), at(SUN, '22:31'))).toEqual([
      `${SUN} 04:01`,
    ]);
  });

  it('the weekly off without a shift of the day before stays closed, also with a check-in of its own', async () => {
    for (const gps of [NIGHT, NONE]) {
      await setGps(gps);
      await h.owner.attendanceDay.deleteMany({ where: { tenantId: A.tenantId } });
      expect(await kept(at(SUN, '01:30'), at(SUN, '12:00'), at(SUN, '23:00'))).toEqual([]);
      await attend(SUN, at(SUN, '01:00'), at(SUN, '23:30'));
      expect(await kept(at(SUN, '01:31'), at(SUN, '12:01'), at(SUN, '23:01'))).toEqual([]);
    }
  });

  it.each([
    ['hours over midnight', NIGHT],
    ['no hours', NONE],
  ])('from the weekly off into a working day (%s): the whole shift is of the day off', async (_n, gps) => {
    await setGps(gps);
    await attend(SUN, at(SUN, '22:00'), at(MON, '05:00'), at(MON, '06:00'));
    expect(await kept(at(SUN, '23:00'), at(MON, '00:30'), at(MON, '04:00'))).toEqual([]);
    // never NOT_TRACKING_DAY: a phone of today would hold that for the whole Monday
    expect(await said(at(MON, '04:00'))).toEqual([
      false,
      'OUTSIDE_HOURS',
      SUN,
      false,
      addMin(at(MON, '06:00'), GRACE).toISOString(),
    ]);
    // the next shift of that working day is its own
    await attend(MON, at(MON, '22:00'), addMin(at(MON, '22:00'), 120));
    expect(await kept(at(MON, '22:30'))).toEqual([`${MON} 22:30`]);
  });

  it('a check-in on the weekly off that is dated the day before opens it only as the late check-in of a running shift', async () => {
    for (const gps of [NIGHT, NONE]) {
      await setGps(gps);
      // the shift of Saturday ended at 00:30
      await clean();
      await attend(SAT, at(SUN, '04:33'), null, at(SUN, '00:30'));
      expect(await kept(at(SUN, '04:40'), at(SUN, '05:30'), at(SUN, '11:00'))).toEqual([]);
      expect((await said(at(SUN, '05:00'))).slice(0, 4)).toEqual([false, 'NOT_TRACKING_DAY', SUN, false]);
      // a correction that put the check-in on the day off
      await clean();
      const row = await attend(SAT, at(SUN, '10:00'), null, at(SUN, '06:00'));
      await h.owner.attendanceDay.update({
        where: { id: row.id },
        data: { source: 'CORRECTION', flags: ['CORRECTED'] },
      });
      expect(await kept(at(SUN, '10:30'), at(SUN, '23:00'))).toEqual([]);
      // twenty minutes past midnight for 22:00 to 06:00
      await clean();
      await attend(SAT, at(SUN, '00:20'), at(SUN, '06:00'), at(SUN, '06:00'));
      expect(await kept(at(SUN, '00:10'), at(SUN, '00:30'), at(SUN, '05:30'))).toEqual([
        `${SUN} 00:30`,
        `${SUN} 05:30`,
      ]);
    }
  });

  it('hours that began on the weekly off: no alert, and those minutes are not expected', async () => {
    await setGps({ ...NIGHT, offlineAlertMinutes: 30 });
    await attend(MON, at(MON, '02:00'), at(MON, '23:00'));
    const minutes = async () => {
      const r = await h
        .http()
        .get(`${api}/admin/tracking/compliance?date=${MON}&pageSize=100`)
        .set((await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD)).headers)
        .expect(200);
      return (r.body.data as { userId: string; expectedMinutes: number }[]).find((x) => x.userId === A.userId)!
        .expectedMinutes;
    };
    // 06:00 to 23:00, not from 02:00
    expect(await minutes()).toBe(17 * 60);
    const alerts = async (day: string, now: Date) => {
      await h.owner.trackingAlert.deleteMany({ where: { tenantId: A.tenantId } });
      return h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) => h.app.get(TrackingAdminService).offlineAlerts(tx, A.tenantId, day, '', now));
    };
    await h.owner.attendanceDay.updateMany({ where: { tenantId: A.tenantId }, data: { checkOutAt: null } });
    expect(await alerts(MON, at(MON, '05:00'))).toMatchObject({ offline: 0, gpsOff: 0 });
    // the control: the hours of Monday itself
    expect(await alerts(MON, at(MON, '23:00'))).toMatchObject({ offline: 1 });
    // work on the weekly off: nothing is taken, so nobody is told
    await h.owner.attendanceDay.deleteMany({ where: { tenantId: A.tenantId } });
    await attend(SUN, at(SUN, '20:00'), null);
    expect(await alerts(SUN, at(SUN, '23:00'))).toMatchObject({ offline: 0, gpsOff: 0 });
  });

  it('no OFFLINE right after the start: it counts from the hours or the start of field work, with that time', async () => {
    const org = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const alerts = async (now: Date) => {
      await h.owner.trackingAlert.deleteMany({ where: { tenantId: A.tenantId } });
      await h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) => h.app.get(TrackingAdminService).offlineAlerts(tx, A.tenantId, MON, '', now));
      return (await h.owner.trackingAlert.findMany({ where: { tenantId: A.tenantId } })).map((x) => [
        x.kind,
        x.startedAt.toISOString(),
        (x.details as { minutes?: number }).minutes,
      ]);
    };
    // the last position is of the day before
    await h.owner.locationLatest.deleteMany({ where: { tenantId: A.tenantId } });
    await setGps({ ...NONE, offlineAlertMinutes: 30 });
    await attend(SAT, at(SAT, '09:00'), at(SAT, '18:00'));
    await kept(at(SAT, '17:00'));
    await setGps({ workWindowOnly: true, trackingStart: '09:00', trackingEnd: '19:00', offlineAlertMinutes: 30 });
    const { id } = await attend(MON, at(MON, '07:00'), null);
    expect(await alerts(at(MON, '09:01'))).toEqual([]);
    expect(await alerts(at(MON, '09:31'))).toEqual([['OFFLINE', at(MON, '09:00').toISOString(), 31]]);
    // the step "start field work"
    const pd = (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).policyDefaults as Record<
      string,
      Prisma.InputJsonObject
    >;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...pd, attendance: { ...(pd.attendance ?? {}), startFieldWorkStep: true } } },
    });
    await h.owner.attendanceDay.update({
      where: { id },
      data: { checkInAt: at(MON, '10:00'), fieldWorkStartedAt: at(MON, '12:00') },
    });
    try {
      expect(await alerts(at(MON, '12:01'))).toEqual([]);
      expect(await alerts(at(MON, '12:40'))).toEqual([['OFFLINE', at(MON, '12:00').toISOString(), 40]]);
    } finally {
      await h.owner.tenant.update({
        where: { id: A.tenantId },
        data: { policyDefaults: org.policyDefaults as Prisma.InputJsonObject },
      });
    }
  });

  it('hours inside one day and working nights: as before', async () => {
    await setGps({ workWindowOnly: true, trackingStart: '09:00', trackingEnd: '19:00' });
    await attend(SAT, at(SAT, '08:30'), at(SUN, '12:00'));
    expect(await kept(at(SAT, '08:45'), at(SAT, '10:00'), at(SUN, '10:00'))).toEqual([`${SAT} 10:00`]);
  });

  describe('the gaps of a closed morning begin at its first hour (as the expected minutes)', () => {
    // the facts job writes the daily summaries of these days: the tests after these count their own
    afterEach(async () => {
      await h.owner.locationDailySummary.deleteMany({ where: { tenantId: A.tenantId } });
    });
    const hhmm = (ms: number) =>
      new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
        new Date(ms),
      );
    /** the facts of the day again, as the job writes them (rule of the day with `notBefore`, stored gaps) */
    const facts = async (day: string) => {
      await h.owner
        .$executeRaw`UPDATE kpi_daily_facts SET tracking_rule = NULL, tracking_gaps = NULL WHERE tenant_id = ${A.tenantId}::uuid AND date = ${day}::date`;
      await h.owner
        .$executeRaw`INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason) VALUES (${A.tenantId}::uuid, ${A.userId}::uuid, ${day}::date, 'test')`;
      const job = h.app.get(InsightsFactsJob);
      const dirty = () =>
        h.owner.kpiDirtyMark.count({ where: { tenantId: A.tenantId, userId: A.userId, date: dayToDate(day) } });
      for (let k = 0; k < 30 && (await dirty()); k++)
        await job.runTenant(A.tenantId, { day: A.today, hhmm: '10:00', only: ['marks'] });
      expect(await dirty()).toBe(0);
    };
    const stored = async (day: string) => {
      const [f] = await h.owner.$queryRaw<{ gaps: [number, number][] | null }[]>`
        SELECT tracking_gaps AS gaps FROM kpi_daily_facts
         WHERE tenant_id = ${A.tenantId}::uuid AND user_id = ${A.userId}::uuid AND date = ${day}::date AND edition = 'LIVE'`;
      return f!.gaps?.map(([a, b]) => `${hhmm(Number(a))}-${hhmm(Number(b))}`) ?? null;
    };
    const timeline = async (day: string) => {
      const web = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
      const t = await h.http().get(`${api}/admin/tracking/timeline?userId=${A.userId}&date=${day}`).set(web.headers);
      expect(t.status).toBe(200);
      return (t.body.data as { gaps: { from: string; to: string }[] }).gaps.map(
        (g) => `${hhmm(Date.parse(g.from))}-${hhmm(Date.parse(g.to))}`,
      );
    };
    /** RPT-07 of the day: gaps, longest gap, GPS off; from the stored gaps, and calculated when none are stored */
    const report = async (day: string) => {
      const web = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
      const one = async () => {
        const r = await h
          .http()
          .post(`${api}/reports/RPT-07/run`)
          .set(web.headers)
          .send({
            filters: { period: { from: day, to: day }, userId: A.userId },
            columns: ['day', 'person', 'gaps', 'longest_gap', 'gps_off'],
            pageSize: 100,
          });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        return (r.body.data as { rows: { cells: Record<string, unknown> }[] }).rows.map((x) =>
          [x.cells.gaps, x.cells.longest_gap, x.cells.gps_off].join(' '),
        );
      };
      const fromStored = await one();
      const where = { tenantId: A.tenantId, userId: A.userId, date: dayToDate(day), edition: 'LIVE' };
      const { trackingGaps } = await h.owner.kpiDailyFact.findFirstOrThrow({ where, select: { trackingGaps: true } });
      await h.owner.kpiDailyFact.updateMany({ where, data: { trackingGaps: Prisma.DbNull } });
      try {
        expect(await one()).toEqual(fromStored);
      } finally {
        await h.owner.kpiDailyFact.updateMany({
          where,
          data: { trackingGaps: trackingGaps === null ? Prisma.DbNull : (trackingGaps as Prisma.InputJsonValue) },
        });
      }
      return fromStored;
    };

    it('check-in 01:00 on the morning after the weekly off, nothing taken before 06:00', async () => {
      await setGps(NIGHT);
      // check-out 06:10: ten minutes, no gap (it was 01:00 to 06:10)
      await attend(MON, at(MON, '01:00'), at(MON, '06:10'), at(MON, '06:00'));
      expect(await kept(at(MON, '02:00'), at(MON, '05:00'))).toEqual([]);
      await facts(MON);
      expect(await stored(MON)).toEqual([]);
      expect(await timeline(MON)).toEqual([]);
      expect(await report(MON)).toEqual(['0 0 0']);

      // check-out 07:00: one gap of 60 minutes from 06:00 (it was 360 from 01:00); the location switched off from 01:30
      // to 06:30 counts from 06:00 too
      await clean();
      await attend(MON, at(MON, '01:00'), at(MON, '07:00'), at(MON, '06:00'));
      expect(await kept(at(MON, '02:00'), at(MON, '05:00'))).toEqual([]);
      await h.owner.trackingAlert.deleteMany({ where: { tenantId: A.tenantId } });
      await h.owner.trackingAlert.create({
        data: {
          tenantId: A.tenantId,
          userId: A.userId,
          kind: 'GPS_OFF',
          startedAt: at(MON, '01:30'),
          endedAt: at(MON, '06:30'),
        },
      });
      try {
        await facts(MON);
        expect(await stored(MON)).toEqual(['06:00-07:00']);
        expect(await timeline(MON)).toEqual(['06:00-07:00']);
        expect(await report(MON)).toEqual(['1 60 30']);
        // the hours changed afterwards to end at 05:00: the past day keeps its rule, on every screen alike
        await setGps({ ...NIGHT, trackingEnd: '05:00' });
        expect(await stored(MON)).toEqual(['06:00-07:00']);
        expect(await timeline(MON)).toEqual(['06:00-07:00']);
        expect(await report(MON)).toEqual(['1 60 30']);
        // a day stored without tracking (mode DISABLED, 0 expected minutes): no gaps on any screen, also after tracking
        // is switched on again (a24b on f31bfc4)
        await setGps({ ...NIGHT, mode: 'DISABLED' });
        await facts(MON);
        await setGps({ ...NIGHT, mode: 'PERIODIC' });
        expect(await stored(MON)).toEqual([]);
        expect(await timeline(MON)).toEqual([]);
        // RPT-07 has no row for a day without tracking
        expect(await report(MON)).toEqual([]);
        // a day without a stored rule: the current policy decides (a24b on ce6a988)
        await h.owner
          .$executeRaw`UPDATE kpi_daily_facts SET tracking_rule = NULL WHERE tenant_id = ${A.tenantId}::uuid AND date = ${MON}::date`;
        await setGps({ ...NIGHT, mode: 'DISABLED' });
        expect(await timeline(MON)).toEqual([]);
        await setGps({ ...NIGHT, mode: 'PERIODIC' });
        expect(await timeline(MON)).toEqual(['06:00-07:00']);
      } finally {
        await h.owner.trackingAlert.deleteMany({ where: { tenantId: A.tenantId } });
      }
    }, 240_000);

    it('with the step "start field work" they begin at the start, as the expected minutes', async () => {
      const org = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
      await setGps(NONE);
      const pd = (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).policyDefaults as Record<
        string,
        Prisma.InputJsonObject
      >;
      await h.owner.tenant.update({
        where: { id: A.tenantId },
        data: { policyDefaults: { ...pd, attendance: { ...(pd.attendance ?? {}), startFieldWorkStep: true } } },
      });
      try {
        const { id } = await attend(SAT, at(SAT, '09:00'), at(SAT, '12:00'));
        await h.owner.attendanceDay.update({ where: { id }, data: { fieldWorkStartedAt: at(SAT, '10:00') } });
        expect(await kept(at(SAT, '11:00'))).toEqual([`${SAT} 11:00`]);
        await facts(SAT);
        // 10:00 to 11:00 and 11:00 to 12:00 (it was 09:00 to 11:00, 120 minutes)
        expect(await stored(SAT)).toEqual(['10:00-11:00', '11:00-12:00']);
        expect(await timeline(SAT)).toEqual(['10:00-11:00', '11:00-12:00']);
        expect(await report(SAT)).toEqual(['2 60 0']);
      } finally {
        await h.owner.tenant.update({
          where: { id: A.tenantId },
          data: { policyDefaults: org.policyDefaults as Prisma.InputJsonObject },
        });
      }
    }, 240_000);
  });

  it('the positions after midnight keep their calendar date in the daily summary', async () => {
    await setGps(NIGHT);
    await attend(SAT, at(SAT, '21:50'), at(SUN, '06:30'), at(SUN, '06:00'));
    await kept(at(SAT, '23:00'), at(SAT, '23:10'), at(SUN, '02:00'), at(SUN, '02:10'));
    await h.app.get(PrismaService).withTenant(A.tenantId, async (tx) => {
      for (const d of [SAT, SUN]) await h.app.get(TrackingAdminService).summarize(tx, A.tenantId, d);
    });
    const s = await h.owner.locationDailySummary.findMany({
      where: { tenantId: A.tenantId },
      orderBy: { date: 'asc' },
    });
    expect(s.map((x) => [x.date.toISOString().slice(0, 10), x.samples])).toEqual([
      [SAT, 2],
      [SUN, 2],
    ]);
  });
});
