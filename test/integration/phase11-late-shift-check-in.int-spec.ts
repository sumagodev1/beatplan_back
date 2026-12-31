import { randomUUID } from 'node:crypto';
import { DayCloseService } from '../../src/attendance/day-close.service.js';
import { localInstant } from '../../src/attendance/attendance-rules.js';
import { addDays, dateToDay, dayToDate } from '../../src/common/dates.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
} from '../support/harness.js';

const api = '/api/v1';
const TZ = 'Asia/Kolkata';
type Answer = { status: string; error?: { code: string; details?: Record<string, unknown> } };

/**
 * P11-B183: the first check-in of a night shift (22:00 to 06:00) after midnight is dated the day on which the shift
 * began. The day close has written that day ABSENT at 22:00 by then. SAT is a working day, SUN the weekly off, MON and
 * TUE working days (moved so that all lie in the past, whenever the suite runs).
 */
describeDb('Phase 11 — the late check-in of a night shift', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let phone: Session;
  let SAT = '';
  let SUN = '';
  let MON = '';
  let TUE = '';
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
  const shiftOf = (startTime: string, endTime: string) =>
    h.owner.shift.updateMany({ where: { tenantId: A.tenantId }, data: { startTime, endTime } });
  const closeDay = (day: string) =>
    h.app
      .get(PrismaService)
      .withTenant(A.tenantId, (tx) =>
        h.app.get(DayCloseService).dayClose(tx, A.tenantId, day, '22:01', at(day, '22:01')),
      );
  const placeholder = (day: string, source: string) =>
    h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId: A.userId,
        date: dayToDate(day),
        source,
        statusCode: null,
      },
    });
  type Op = Parameters<typeof syncOp>[0];
  const send = async (now: Date, ops: Op[], deviceTime: Date | null = now): Promise<Answer[]> => {
    const r = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set({ ...phone.headers, 'Idempotency-Key': randomUUID() })
      .send({
        ...(deviceTime ? { deviceTime: deviceTime.toISOString() } : {}),
        operations: ops.map((op) => syncOp({ clientTime: now.toISOString(), ...op })),
      })
      .expect(200);
    return r.body.data.results as Answer[];
  };
  /** The server's clock stands at `now`. */
  const clockAt = async <T>(now: Date, run: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      return await run();
    } finally {
      vi.useRealTimers();
    }
  };
  /** Sends operations of the phone in one push; the server's clock stands at `now`. */
  const pushAll = (now: Date, ops: Op[], deviceTime: Date | null = now) =>
    clockAt(now, () => send(now, ops, deviceTime));
  const push = async (now: Date, op: Op) => (await pushAll(now, [op]))[0]!;
  const inOp = (date: string, made: Date, entityId: string = randomUUID()): Op => ({
    entity: 'attendance',
    op: 'CREATE',
    entityId,
    payload: { date, checkInLat: 19.99, checkInLng: 73.78 },
    clientTime: made.toISOString(),
  });
  const checkIn = async (
    now: Date,
    date: string,
    made = now,
    entityId: string = randomUUID(),
    deviceTime: Date | null = now,
  ) => (await pushAll(now, [inOp(date, made, entityId)], deviceTime))[0]!;
  const liveDay = (day: string) =>
    h.owner.attendanceDay.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, date: dayToDate(day), deletedAt: null },
    });
  const live = async () =>
    (
      await h.owner.attendanceDay.findMany({
        where: { tenantId: A.tenantId, userId: A.userId, deletedAt: null, date: { gte: dayToDate(SAT) } },
        orderBy: { date: 'asc' },
      })
    ).map((d) => [dateToDay(d.date), d.source, d.statusCode, d.checkInAt?.toISOString() ?? null]);
  const facts = async (day: string) => {
    await h.app
      .get(InsightsFactsJob)
      .runTenant(A.tenantId, { day: MON, hhmm: '03:00', now: at(MON, '03:00'), only: ['marks'] });
    const f = await h.owner.kpiDailyFact.findFirst({
      where: { tenantId: A.tenantId, userId: A.userId, date: dayToDate(day), edition: 'LIVE' },
    });
    return [Number(f?.attendedDays), Number(f?.absentDays)];
  };
  const kept = async (...times: Date[]) => {
    const batchId = randomUUID();
    const r = await h
      .http()
      .post(`${api}/mobile/tracking/batches`)
      .set({ ...phone.headers, 'Idempotency-Key': batchId })
      .send({
        batchId,
        deviceTime: new Date().toISOString(),
        samples: times.map((t, i) => ({
          recordedAt: t.toISOString(),
          lat: 19.99 + i / 1000,
          lng: 73.78,
          accuracyM: 8,
        })),
      })
      .expect(200);
    return (r.body.data as { stored: number }).stored;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'LSC');
    phone = await login(h, A.code);
    [SAT, SUN, MON, TUE] = [-5, -4, -3, -2].map((d) => addDays(A.today, d)) as [string, string, string, string];
    const weekday = dayToDate(SUN).getUTCDay() || 7;
    expect(
      (await h.owner.weeklyOff.updateMany({ where: { tenantId: A.tenantId }, data: { weekday } })).count,
    ).toBeGreaterThan(0);
    // the people of the organization were there before these days
    await h.owner.user.updateMany({
      where: { tenantId: A.tenantId },
      data: { createdAt: at(addDays(SAT, -30), '09:00') },
    });
    await setGps(NIGHT);
  });
  beforeEach(async () => {
    await shiftOf('22:00', '06:00');
    await h.owner.attendanceDay.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.$executeRaw`DELETE FROM location_samples WHERE tenant_id = ${A.tenantId}::uuid`;
  });
  afterAll(async () => h?.close());

  it('ABSENT was written in the evening: 00:20 takes the day of the shift, with its figures and its positions', async () => {
    await closeDay(SAT);
    const [absent] = await live();
    expect(absent).toEqual([SAT, 'JOB', 'ABSENT', null]);
    expect(await facts(SAT)).toEqual([0, 1]);
    const old = await h.owner.attendanceDay.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, date: dayToDate(SAT) },
    });
    expect(await checkIn(at(SUN, '00:20'), SAT)).toMatchObject({ status: 'ACCEPTED' });
    expect(await live()).toEqual([[SAT, 'SYNC', 'LATE', at(SUN, '00:20').toISOString()]]);
    const day = await h.owner.attendanceDay.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, date: dayToDate(SAT), deletedAt: null },
    });
    // 15 minutes of the shift's grace
    expect([day.lateMinutes, day.expectedEnd]).toEqual([125, at(SUN, '06:00')]);
    // the phone gets a tombstone for the ABSENT row
    expect((await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: old.id } })).deletedAt).not.toBeNull();
    expect(await facts(SAT)).toEqual([1, 0]);
    expect(await kept(at(SUN, '01:00'), at(SUN, '05:00'), at(SUN, '06:30'))).toBe(2);
  });

  it('made at 22:05 without a network and sent after midnight: the same', async () => {
    await closeDay(SAT);
    expect(await checkIn(at(SUN, '00:30'), SAT, at(SAT, '22:05'))).toMatchObject({ status: 'ACCEPTED' });
    expect(await live()).toEqual([[SAT, 'SYNC', expect.any(String), at(SAT, '22:05').toISOString()]]);
  });

  const closed = {
    status: 'REJECTED',
    error: { code: 'INVALID_TRANSITION', details: { reason: 'DAY_CLOSED' } },
  };
  it.each([
    ['at 22:05, sent at 06:00', '22:05', '06:00'],
    ['at 00:20, sent at 09:00', '00:20', '09:00'],
    ['at 05:59, sent at 23:59', '05:59', '23:59'],
  ])('made without a network %s: still the day of the shift', async (_n, made, sent) => {
    await closeDay(SAT);
    const time = at(made > '12:00' ? SAT : SUN, made);
    expect(await checkIn(at(SUN, sent), SAT, time)).toMatchObject({ status: 'ACCEPTED' });
    expect(await live()).toEqual([[SAT, 'SYNC', expect.any(String), time.toISOString()]]);
    expect((await liveDay(SAT)).flags).toContain('OFFLINE');
  });

  it('made at the end of the shift or later, or sent on a later day: closed', async () => {
    await closeDay(SAT);
    expect(await checkIn(at(SUN, '06:00'), SAT)).toMatchObject(closed);
    expect(await checkIn(at(SUN, '09:00'), SAT, at(SUN, '06:00'))).toMatchObject(closed);
    expect(await checkIn(at(MON, '00:00'), SAT, at(SUN, '00:20'))).toMatchObject(closed);
    expect(await live()).toEqual([[SAT, 'JOB', 'ABSENT', null]]);
  });

  it('the recorded time is the one every offline check-in gets: a phone clock that is wrong opens nothing', async () => {
    await closeDay(SAT);
    // the clock of the phone is three hours behind: the time of the server counts, and by it the shift has ended
    expect(await checkIn(at(SUN, '08:00'), SAT, at(SUN, '05:00'), randomUUID(), at(SUN, '05:00'))).toMatchObject(
      closed,
    );
    // no time of the phone to compare with: taken as before, marked for the reviewer
    expect(await checkIn(at(SUN, '08:00'), SAT, at(SUN, '00:20'), randomUUID(), null)).toMatchObject({
      status: 'ACCEPTED',
    });
    expect((await liveDay(SAT)).flags).toEqual(expect.arrayContaining(['OFFLINE', 'NO_DEVICE_TIME']));
  });

  it('check-in and check-out of the night in one push the morning after: both count', async () => {
    await closeDay(SAT);
    const id = randomUUID();
    const out: Op = {
      entity: 'attendance',
      op: 'UPDATE',
      entityId: id,
      baseVersion: 1,
      payload: { checkOut: true },
      clientTime: at(SUN, '05:50').toISOString(),
    };
    const answers = await pushAll(at(SUN, '09:00'), [inOp(SAT, at(SUN, '00:20'), id), out]);
    expect(answers.map((x) => x.status)).toEqual(['ACCEPTED', 'ACCEPTED']);
    const day = await liveDay(SAT);
    expect([day.checkInAt, day.checkOutAt]).toEqual([at(SUN, '00:20'), at(SUN, '05:50')]);
    expect(day.flags).not.toContain('AUTO_CHECKOUT');
  });

  it('the night before arrives when the next night is already open: each has its own day', async () => {
    await placeholder(MON, 'JOB');
    expect(await checkIn(at(TUE, '22:00'), TUE)).toMatchObject({ status: 'ACCEPTED' });
    expect(await checkIn(at(TUE, '22:10'), MON, at(TUE, '00:20'))).toMatchObject({ status: 'ACCEPTED' });
    expect((await live()).map((d) => [d[0], d[3]])).toEqual([
      [MON, at(TUE, '00:20').toISOString()],
      [TUE, at(TUE, '22:00').toISOString()],
    ]);
  });

  it('two phones at the same moment, one dates the night by the old rule: one of them is taken', async () => {
    const now = at(TUE, '00:20');
    for (let round = 0; round < 8; round++) {
      await h.owner.attendanceDay.deleteMany({ where: { tenantId: A.tenantId } });
      await placeholder(MON, 'JOB');
      const dates = round % 2 ? [MON, TUE] : [TUE, MON];
      const answers = await clockAt(now, () => Promise.all(dates.map((d) => send(now, [inOp(d, now)]))));
      expect(
        answers
          .flat()
          .map((x) => x.status)
          .sort(),
      ).toEqual(['ACCEPTED', 'REJECTED']);
      expect((await live()).filter((d) => d[3])).toHaveLength(1);
    }
  });

  it.each(['LEAVE', 'CALENDAR'])('sent after the shift, a row of source %s stays', async (source) => {
    await placeholder(SAT, source);
    expect(await checkIn(at(SUN, '07:00'), SAT, at(SUN, '00:20'))).toMatchObject(closed);
    expect(await live()).toEqual([[SAT, source, null, null]]);
  });

  it.each([
    ['LEAVE', 'INVALID_TRANSITION', 'DAY_CLOSED'],
    ['CALENDAR', 'INVALID_TRANSITION', 'DAY_CLOSED'],
    ['CORRECTION', 'DUPLICATE', 'MARKED_BY_CORRECTION'],
  ])('a row of source %s stays: %s %s', async (source, code, reason) => {
    const { id } = await placeholder(SAT, source);
    expect(await checkIn(at(SUN, '00:20'), SAT)).toMatchObject({
      status: 'REJECTED',
      error: { code, details: { reason, dayId: id } },
    });
    // also with the id of that row, as a phone may send it
    expect(await checkIn(at(SUN, '00:20'), SAT, at(SUN, '00:20'), id)).toMatchObject({
      status: 'REJECTED',
      error: { code },
    });
    expect(await live()).toEqual([[SAT, source, null, null]]);
  });

  it('one row per shift: the same night is already dated the next day (a phone without this rule)', async () => {
    expect(await checkIn(at(TUE, '00:20'), TUE)).toMatchObject({ status: 'ACCEPTED' });
    const { id } = await h.owner.attendanceDay.findFirstOrThrow({ where: { tenantId: A.tenantId } });
    expect(await checkIn(at(TUE, '00:40'), MON)).toMatchObject({
      status: 'REJECTED',
      error: { code: 'DUPLICATE', details: { reason: 'ALREADY_CHECKED_IN', date: TUE, dayId: id } },
    });
  });

  it('the next night has its own day', async () => {
    await placeholder(MON, 'JOB');
    const id = randomUUID();
    expect(await checkIn(at(TUE, '00:20'), MON, at(TUE, '00:20'), id)).toMatchObject({ status: 'ACCEPTED' });
    const { version } = await h.owner.attendanceDay.findUniqueOrThrow({ where: { id } });
    const out = {
      entity: 'attendance',
      op: 'UPDATE',
      entityId: id,
      baseVersion: version,
      payload: { checkOut: true },
    } as const;
    expect(await push(at(TUE, '06:00'), out)).toMatchObject({ status: 'ACCEPTED' });
    expect(await checkIn(at(TUE, '22:00'), TUE)).toMatchObject({ status: 'ACCEPTED' });
    expect((await live()).map((d) => d[0])).toEqual([MON, TUE]);
  });

  it('a shift inside one day: as before', async () => {
    await shiftOf('09:30', '18:30');
    await placeholder(SAT, 'JOB');
    expect(await checkIn(at(SUN, '00:20'), SAT)).toMatchObject({ error: { details: { reason: 'DATE_MISMATCH' } } });
    expect(await checkIn(at(SUN, '00:20'), SAT, at(SAT, '18:00'))).toMatchObject({
      error: { details: { reason: 'DAY_CLOSED' } },
    });
  });
});
