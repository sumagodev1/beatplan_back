import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { DayCloseService } from '../../src/attendance/day-close.service.js';
import { addDays, dateToDay, todayIn } from '../../src/common/dates.js';
import { FieldMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const D = (day: string) => new Date(`${day}T00:00:00Z`);
/** An instant in the organization's time (Asia/Kolkata) */
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
const STEPS = ['autoCheckout', 'dayClose', 'dayCloseCatchUp'];
const FIELD = ['att.record.mark'];

type Person = {
  created?: string;
  joining?: string;
  history?: [from: string, to: string, on: string][];
  status?: string;
};

/**
 * PHASE11_CONTRACT §2.6 "Day close that catches up" (B3e). The example of the contract, moved to days that are over: Monday
 * 4 January 2027 there is Monday 2 November 2026 here, two weeks and one day later everything is closed. Weekly off
 * Sunday, auto check-out 22:00. All expected numbers are typed from the table of the contract.
 */
describeDb('Phase 11 B3e — day close that catches up (§2.6)', () => {
  let h: Harness;
  let field: FieldMaintenanceJob;
  let svc: DayCloseService;

  beforeAll(async () => {
    h = await createHarness();
    field = h.app.get(FieldMaintenanceJob);
    svc = h.app.get(DayCloseService);
  }, 240_000);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.assign(svc.limits, { runSeconds: 60 });
  });
  afterAll(async () => h?.close());

  /** The clock of the server; the job and the requests run at this moment. */
  const clock = (day: string, hhmm: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at(day, hhmm));
  };

  /** An organization with only these people who may mark attendance; weekly off Sunday. */
  const org = async (prefix: string, people: Record<string, Person>) => {
    const T = await seedTestTenant(h, prefix);
    const { tenantId } = T;
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const pd = t.policyDefaults as Record<string, Record<string, unknown>>;
    await h.owner.tenant.update({
      where: { id: tenantId },
      data: {
        createdAt: D('2026-01-01'),
        policyDefaults: {
          ...pd,
          attendance: { ...pd.attendance, autoCheckoutTime: '22:00', correctionWindowDays: 7 },
        },
      },
    });
    const cal = await h.owner.calendar.findFirstOrThrow({ where: { tenantId, isDefault: true } });
    await h.owner.weeklyOff.deleteMany({ where: { tenantId } });
    await h.owner.weeklyOff.create({
      data: { tenantId, calendarId: cal.id, weekday: 7, weeks: [], halfDay: false, effectiveFrom: D('2026-01-01') },
    });
    await h.owner.userRole.deleteMany({ where: { tenantId, userId: T.userId } });
    const role = await h.owner.role.create({
      data: {
        tenantId,
        key: 'MARKS',
        status: 'ACTIVE',
        confirmedAt: new Date(),
        name: 'Marks attendance',
        permissionKeys: [...FIELD, 'portal.mobile.access', 'att.correction.request'],
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    // nobody else marks attendance
    for (const r of await h.owner.role.findMany({ where: { tenantId, id: { not: role.id } } }))
      await h.owner.role.update({
        where: { id: r.id },
        data: { permissionKeys: r.permissionKeys.filter((k) => !FIELD.includes(k)) },
      });
    const id: Record<string, string> = {};
    let n = 0;
    for (const [key, p] of Object.entries(people)) {
      n++;
      const u = await h.owner.user.create({
        data: {
          tenantId,
          employeeCode: key,
          name: key,
          mobile: `90000001${String(n).padStart(2, '0')}`,
          status: (p.status ?? 'ACTIVE') as 'ACTIVE',
          createdAt: at(p.created ?? '2026-06-01', '09:00'),
          locationDisclosureAcceptedAt: D('2026-06-01'),
          locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
        },
      });
      id[key] = u.id;
      await h.owner.userRole.create({ data: { tenantId, userId: u.id, roleId: role.id } });
      if (p.joining)
        await h.owner.employeeProfile.create({ data: { tenantId, userId: u.id, joiningDate: D(p.joining) } });
      for (const [fromStatus, toStatus, on] of p.history ?? [])
        await h.owner.employeeStatusHistory.create({
          data: { tenantId, userId: u.id, fromStatus, toStatus, effectiveOn: D(on) },
        });
    }
    const run = (day: string, hhmm: string, only = STEPS) => {
      clock(day, hhmm);
      return field.runTenant(tenantId, { now: at(day, hhmm), only });
    };
    /** live rows of a person from … to as "ABSENT 11, HOLIDAY 1", or by day */
    const rows = (who: string | null, from: string, to: string) =>
      h.owner.attendanceDay.findMany({
        where: { tenantId, deletedAt: null, date: { gte: D(from), lte: D(to) }, ...(who ? { userId: id[who] } : {}) },
        orderBy: [{ date: 'asc' }, { userId: 'asc' }],
      });
    const count = async (who: string, from: string, to: string) => {
      const out: Record<string, number> = {};
      for (const r of await rows(who, from, to)) out[r.statusCode!] = (out[r.statusCode!] ?? 0) + 1;
      return out;
    };
    const days = async (who: string, from: string, to: string) =>
      Object.fromEntries((await rows(who, from, to)).map((r) => [dateToDay(r.date), r.statusCode]));
    const state = () => h.owner.attendanceCloseState.findUniqueOrThrow({ where: { tenantId } });
    /** the state as the job left it; the weekly off of the set-up asked for a refresh, that is done */
    const closedTo = (day: string) =>
      h.owner.attendanceCloseState.update({
        where: { tenantId },
        data: { closedThrough: D(day), refreshFrom: null },
      });
    const audits = async (action: string) =>
      (await h.owner.auditLog.findMany({ where: { tenantId, action } }))
        .map((a) => a.after as Record<string, unknown>)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const admin = () => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const send = async (s: WebSession, method: 'post' | 'delete', path: string, body: object) => {
      const r = await h.http()[method](`/api/v1/admin${path}`).set(s.headers).send(body);
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return r.body.data as { id: string; version: number };
    };
    const holiday = async (s: WebSession, date: string) =>
      send(s, 'post', '/holidays', { date, name: `Holiday ${date}`, typeCode: 'NATIONAL', reason: 'test' });
    return {
      closedTo,
      T,
      tenantId,
      id,
      run,
      rows,
      count,
      days,
      state,
      audits,
      admin,
      send,
      holiday,
      calendarId: cal.id,
    };
  };
  type Org = Awaited<ReturnType<typeof org>>;

  /** Everything the catch-up must not touch (§2.6 "No flood of messages"). */
  const quiet = async (tenantId: string) => {
    const where = { tenantId };
    return {
      outbox: await h.owner.outboxEvent.count({ where }),
      notifications: await h.owner.notification.count({ where }),
      exceptions: await h.owner.exceptionEvent.count({ where }),
      replanning: await h.owner.replanningEvent.count({ where }),
      approvals: await h.owner.approvalRequest.count({ where }),
      leave: await h.owner.leaveAccrual.count({ where }),
    };
  };

  describe('the example of the contract: the server stops for two weeks', () => {
    let o: Org;
    let before: Awaited<ReturnType<typeof quiet>>;
    let phone: Session;
    const [FROM, TO] = ['2026-11-02', '2026-11-15'];

    it('before the stop everything up to yesterday is closed', async () => {
      o = await org('B3E', {
        P1: {},
        P2: { status: 'EXITED', history: [['ACTIVE', 'EXITED', '2026-11-06']] },
        P3: {},
        P4: { created: '2026-10-30', joining: '2026-11-09' },
      });
      await o.run('2026-11-02', '14:55');
      const s = await o.state();
      expect(dateToDay(s.closedThrough!)).toBe('2026-11-01');
      expect([s.waitFrom, s.refreshFrom]).toEqual([null, null]);
      // the first run goes back 4 days, not further
      expect(await o.days('P1', '2026-10-01', '2026-11-02')).toEqual({
        '2026-10-30': 'ABSENT',
        '2026-10-31': 'ABSENT',
        '2026-11-01': 'WEEKLY_OFF',
      });
      expect(await o.rows('P4', '2026-10-01', '2026-11-02')).toEqual([]);
    });

    it('back after two weeks: nothing is closed for 24 hours, a holiday is entered, the phone delivers 11 days', async () => {
      await o.run('2026-11-16', '10:00');
      const s = await o.state();
      expect([dateToDay(s.waitFrom!), dateToDay(s.waitTo!)]).toEqual([FROM, TO]);
      expect(s.waitUntil!.toISOString()).toBe(at('2026-11-17', '10:00').toISOString());
      expect(await o.rows(null, FROM, '2026-11-16')).toEqual([]);

      await o.holiday(await o.admin(), '2026-11-11');
      clock('2026-11-16', '11:00');
      phone = await login(h, o.T.code, '9000000103');
      const worked = ['03', '04', '05', '06', '07', '09', '10', '11', '12', '13', '14'].map((d) => `2026-11-${d}`);
      for (const day of worked) {
        const dayId = randomUUID();
        const op = (x: Record<string, unknown>) => syncOp({ entity: 'attendance', entityId: dayId, ...x });
        const r = await h
          .http()
          .post('/api/v1/mobile/sync/push')
          .set(phone.headers)
          .send({
            deviceTime: new Date().toISOString(),
            operations: [
              op({
                op: 'CREATE',
                payload: { date: day, checkInLat: 19.99, checkInLng: 73.78 },
                clientTime: at(day, '09:30').toISOString(),
              }),
              op({
                op: 'UPDATE',
                baseVersion: 1,
                payload: { checkOut: true, checkOutLat: 19.99, checkOutLng: 73.78 },
                clientTime: at(day, '19:00').toISOString(),
              }),
            ],
          });
        const got = (r.body.data.results as { status: string; error?: unknown }[]).map((x) => x.status);
        expect(got, `${day} ${JSON.stringify(r.body.data.results)}`).toEqual(['ACCEPTED', 'ACCEPTED']);
      }
      // today and newer days close as always while the old ones wait
      await o.run('2026-11-16', '22:05');
      expect(await o.days('P1', FROM, '2026-11-16')).toEqual({ '2026-11-16': 'ABSENT' });
      await o.run('2026-11-16', '23:40');
      await o.run('2026-11-17', '00:20');
      await o.run('2026-11-17', '09:55');
      expect(await o.rows('P1', FROM, TO)).toEqual([]);
      expect(dateToDay((await o.state()).closedThrough!)).toBe('2026-11-01');
      before = await quiet(o.tenantId);
    });

    it('after the wait: 29 rows with the statuses of the table, one audit row per day, no message', async () => {
      const had = (await o.rows(null, FROM, TO)).length;
      const r = await o.run('2026-11-17', '10:01');
      expect(await o.count('P1', FROM, TO)).toEqual({ ABSENT: 11, HOLIDAY: 1, WEEKLY_OFF: 2 });
      expect(await o.count('P2', FROM, TO)).toEqual({ ABSENT: 5 });
      expect(Object.keys(await o.days('P2', FROM, '2026-11-17'))).toEqual(
        ['02', '03', '04', '05', '06'].map((d) => `2026-11-${d}`),
      );
      const placed = (await o.rows('P3', FROM, TO)).filter((x) => !x.checkInAt);
      expect(placed.map((x) => [dateToDay(x.date), x.statusCode])).toEqual([
        ['2026-11-02', 'ABSENT'],
        ['2026-11-08', 'WEEKLY_OFF'],
        ['2026-11-15', 'WEEKLY_OFF'],
      ]);
      expect(await o.count('P4', FROM, TO)).toEqual({ ABSENT: 5, HOLIDAY: 1, WEEKLY_OFF: 1 });
      expect((await o.rows(null, FROM, TO)).length - had).toBe(29);
      const s = await o.state();
      expect(dateToDay(s.closedThrough!)).toBe('2026-11-16');
      expect([s.waitFrom, s.waitTo, s.waitUntil]).toEqual([null, null, null]);
      // the hourly step filled the last 3 days (14, 15 and 16 November), the catch-up the 12 days before
      expect(r.daysCaughtUp).toBe(15);
      // each day that was closed too late has its audit row, whichever step closed it; the 16th was closed in time
      const audited = (await o.audits('attendance.day_close_caught_up')).filter((a) => String(a.date) >= FROM);
      expect(audited.map((a) => a.date)).toEqual(Array.from({ length: 14 }, (_, i) => addDays(FROM, i)));
      const caughtUp = audited.slice(0, 12); // 2 to 13 November
      expect(caughtUp.reduce((n, a) => n + (a.created as number), 0)).toBe(r.rowsCaughtUp);
      expect(await quiet(o.tenantId)).toEqual(before);
      const ev = await h.owner.attendanceEvent.findMany({
        where: { tenantId: o.tenantId, kind: 'DAY_CLOSED', date: D('2026-11-05') },
      });
      expect(ev.map((e) => e.data)).toEqual(ev.map(() => ({ statusCode: 'ABSENT', catchUp: true })));
      expect(ev.length).toBe(2); // P1 and P2; P3 worked, P4 had not begun
    });

    it('a second run writes nothing', async () => {
      const n = await h.owner.attendanceDay.count({ where: { tenantId: o.tenantId } });
      const e = await h.owner.attendanceEvent.count({ where: { tenantId: o.tenantId } });
      const r = await o.run('2026-11-17', '10:06');
      expect([r.daysClosed, r.rowsCaughtUp, r.rowsRecalculated]).toEqual([0, 0, 0]);
      expect(await h.owner.attendanceDay.count({ where: { tenantId: o.tenantId } })).toBe(n);
      expect(await h.owner.attendanceEvent.count({ where: { tenantId: o.tenantId } })).toBe(e);
    });

    it('a holiday entered afterwards changes only the two rows of the job, and the worked day stays', async () => {
      clock('2026-11-18', '09:00');
      const admin = await o.admin();
      const hol = await o.holiday(admin, '2026-11-12');
      expect(dateToDay((await o.state()).refreshFrom!)).toBe('2026-11-12');
      const p3 = (await o.rows('P3', '2026-11-12', '2026-11-12'))[0]!;
      const p1 = (await o.rows('P1', '2026-11-12', '2026-11-12'))[0]!;
      const audited = (await o.audits('attendance.day_close_caught_up')).length;
      const r = await o.run('2026-11-18', '09:05');
      expect(r.rowsRecalculated).toBe(2);
      expect(await o.count('P1', FROM, TO)).toEqual({ ABSENT: 10, HOLIDAY: 2, WEEKLY_OFF: 2 });
      expect(await o.count('P4', FROM, TO)).toEqual({ ABSENT: 4, HOLIDAY: 2, WEEKLY_OFF: 1 });
      expect((await o.rows('P3', '2026-11-12', '2026-11-12'))[0]).toEqual(p3);
      const now = (await o.rows('P1', '2026-11-12', '2026-11-12'))[0]!;
      expect(now).toMatchObject({ id: p1.id, version: p1.version + 1, source: 'CALENDAR', statusCode: 'HOLIDAY' });
      const [ev] = await h.owner.attendanceEvent.findMany({ where: { dayId: p1.id }, orderBy: { serverAt: 'desc' } });
      expect(ev!.data).toEqual({ statusCode: 'HOLIDAY', previousStatusCode: 'ABSENT', reason: 'CALENDAR' });
      expect((await o.state()).refreshFrom).toBeNull();
      expect((await o.audits('attendance.day_close_caught_up')).length).toBe(audited);

      // … and back when it is deleted
      await o.send(admin, 'delete', `/holidays/${hol.id}`, { version: hol.version, reason: 'test' });
      expect((await o.run('2026-11-18', '09:10')).rowsRecalculated).toBe(2);
      expect((await o.days('P1', '2026-11-12', '2026-11-12'))['2026-11-12']).toBe('ABSENT');
      await o.holiday(admin, '2026-11-12');
      await o.run('2026-11-18', '09:15');
    });

    it('the KPI facts follow: P1 working 10, absent 10; P3 working 10, attended 9, absent 1, worked off days 2', async () => {
      clock('2026-11-18', '09:20');
      const pairs = Object.values(o.id).flatMap((userId) =>
        Array.from({ length: 14 }, (_, i) => ({
          tenantId: o.tenantId,
          userId,
          date: D(addDays(FROM, i)),
          reason: 't',
        })),
      );
      await h.owner.kpiDirtyMark.createMany({ data: pairs });
      await h.app.get(InsightsFactsJob).runTenant(o.tenantId, { now: at('2026-11-18', '09:20'), only: ['marks'] });
      const sum = async (who: string) => {
        const { _sum } = await h.owner.kpiDailyFact.aggregate({
          where: { tenantId: o.tenantId, userId: o.id[who]!, edition: 'LIVE', date: { gte: D(FROM), lte: D(TO) } },
          _sum: { workingDay: true, attendedDays: true, absentDays: true, workedOffDays: true },
        });
        return Object.values(_sum).map(Number);
      };
      expect(await sum('P1')).toEqual([10, 0, 10, 0]);
      expect(await sum('P3')).toEqual([10, 9, 1, 2]);
      expect(await sum('P2')).toEqual([5, 0, 5, 0]);
      expect(await sum('P4')).toEqual([4, 0, 4, 0]);
    });

    it('a caught-up day can be corrected until the window after the day it was written, not longer', async () => {
      const phones = new Map<string, Session>();
      const ask = async (day: string, on: string) => {
        clock(on, '12:00');
        if (!phones.has(on)) phones.set(on, await login(h, o.T.code, '9000000103'));
        phone = phones.get(on)!;
        const r = await h
          .http()
          .post('/api/v1/mobile/attendance/corrections')
          .set({ ...phone.headers, 'Idempotency-Key': randomUUID() })
          .send({ date: day, kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' });
        return r.status === 200 ? 200 : (r.body.error as { details?: { code: string }[] }).details?.[0]?.code;
      };
      // written on 17 November, window 7 days: until 24 November; the day itself is 22 days back
      expect(await ask('2026-11-08', '2026-11-24')).toBe(200);
      // a day the person worked was never open for longer
      expect(await ask('2026-11-12', '2026-11-25')).toBe('OUTSIDE_WINDOW');
      expect(await ask('2026-11-02', '2026-11-25')).toBe('OUTSIDE_WINDOW');
    });
  });

  describe('when it waits, and how far it goes back', () => {
    it('a day that waited is a caught-up day, also when the hourly step reaches it first', async () => {
      const o = await org('B3EH', { A: {} });
      const { policyDefaults } = await h.owner.tenant.findUniqueOrThrow({ where: { id: o.tenantId } });
      const pd = policyDefaults as Record<string, Record<string, unknown>>;
      await h.owner.tenant.update({
        where: { id: o.tenantId },
        data: { policyDefaults: { ...pd, attendance: { ...pd.attendance, correctionWindowDays: 1 } } },
      });
      await o.run('2026-11-02', '08:00');
      await o.run('2026-11-05', '10:00'); // back after a stop: the 2nd to the 4th wait for the phones
      await o.run('2026-11-05', '23:30');
      expect(await o.days('A', '2026-11-02', '2026-11-04')).toEqual({});
      await o.run('2026-11-06', '00:20');
      expect(await o.days('A', '2026-11-02', '2026-11-05')).toEqual({ '2026-11-05': 'ABSENT' });
      // the wait is over: the hourly step reaches the 3rd and the 4th before the catch-up does
      await o.run('2026-11-06', '10:10');
      expect(await o.days('A', '2026-11-02', '2026-11-06')).toEqual({
        '2026-11-02': 'ABSENT',
        '2026-11-03': 'ABSENT',
        '2026-11-04': 'ABSENT',
        '2026-11-05': 'ABSENT',
      });
      const events = await h.owner.attendanceEvent.findMany({
        where: { tenantId: o.tenantId, kind: 'DAY_CLOSED', date: { gte: D('2026-11-02') } },
        orderBy: { date: 'asc' },
      });
      const late = (e: (typeof events)[number]) => (e.data as { catchUp?: boolean }).catchUp ?? false;
      expect(events.map((e) => [dateToDay(e.date), late(e)])).toEqual([
        ['2026-11-02', true],
        ['2026-11-03', true],
        ['2026-11-04', true],
        ['2026-11-05', false], // yesterday, closed in time
      ]);
      expect((await o.audits('attendance.day_close_caught_up')).slice(-3)).toEqual(
        ['2026-11-02', '2026-11-03', '2026-11-04'].map((date) => ({ date, created: 1 })),
      );
      // with a window of one day the person can still correct them
      const phone = await login(h, o.T.code, '9000000101');
      const r = await h
        .http()
        .post('/api/v1/mobile/attendance/corrections')
        .set({ ...phone.headers, 'Idempotency-Key': randomUUID() })
        .send({ date: '2026-11-03', kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    });

    it('a stop shorter than an hour, or within one day, does not wait', async () => {
      const o = await org('B3EW', { A: {} });
      await o.run('2026-11-02', '08:00');
      await o.run('2026-11-02', '21:00'); // 13 hours, the same day
      expect((await o.state()).waitFrom).toBeNull();
      await o.run('2026-11-02', '23:30');
      await o.run('2026-11-03', '00:20'); // 50 minutes over midnight
      expect((await o.state()).waitFrom).toBeNull();
      expect(await o.days('A', '2026-11-02', '2026-11-03')).toEqual({ '2026-11-02': 'ABSENT' });
      await o.run('2026-11-04', '00:30');
      expect(dateToDay((await o.state()).waitFrom!)).toBe('2026-11-03');
      expect(Object.keys(await o.days('A', '2026-11-03', '2026-11-04'))).toEqual([]);
      // a second stop while the first wait runs: the earlier day is kept
      await o.run('2026-11-05', '00:10');
      const s = await o.state();
      expect([dateToDay(s.waitFrom!), dateToDay(s.waitTo!)]).toEqual(['2026-11-03', '2026-11-04']);
      expect(s.waitUntil!.toISOString()).toBe(at('2026-11-06', '00:10').toISOString());
    });

    it('more than 62 days: the older ones stay without a row, and one audit row names them', async () => {
      const o = await org('B3EL', { A: {} });
      await o.closedTo('2026-07-31');
      const r = await o.run('2026-11-02', '10:00');
      expect(await o.audits('attendance.day_close_skipped')).toEqual([{ from: '2026-08-01', to: '2026-08-31' }]);
      const all = Object.keys(await o.days('A', '2026-07-01', '2026-11-02'));
      expect([all[0], all.at(-1), all.length]).toEqual(['2026-09-01', '2026-11-01', 62]);
      expect(r.daysCaughtUp).toBe(62);
    });

    it('no rows for days with the module switched off, nor for days on which the organization was suspended', async () => {
      const o = await org('B3EM', { A: {} });
      await o.run('2026-11-02', '10:00');
      const ent = h.app.get(EntitlementService);
      const real = ent.enabledModules.bind(ent);
      const off = vi
        .spyOn(ent, 'enabledModules')
        .mockImplementation(async (t) => (await real(t)).filter((m) => m !== 'attendance'));
      for (const d of ['02', '03', '04']) {
        await o.run(`2026-11-${d}`, '23:30');
        await o.run(addDays(`2026-11-${d}`, 1), '00:05');
      }
      off.mockRestore();
      expect(dateToDay((await o.state()).moduleOffThrough!)).toBe('2026-11-05');
      await o.run('2026-11-05', '00:10');
      await o.run('2026-11-05', '23:30');
      await o.run('2026-11-06', '00:10');
      expect(await o.rows('A', '2026-11-02', '2026-11-06')).toEqual([]);
      await o.run('2026-11-06', '23:30');
      expect(await o.days('A', '2026-11-02', '2026-11-06')).toEqual({ '2026-11-06': 'ABSENT' });

      // suspended from Saturday 7 November noon to Tuesday 10 November noon: Sunday and Monday are whole days
      await h.owner.tenantStatusHistory.createMany({
        data: [
          ['ACTIVE', 'SUSPENDED', '2026-11-07'],
          ['SUSPENDED', 'ACTIVE', '2026-11-10'],
        ].map(([fromStatus, toStatus, d]) => ({
          tenantId: o.tenantId,
          fromStatus: fromStatus as 'ACTIVE',
          toStatus: toStatus as 'ACTIVE',
          action: 'TEST',
          actorType: 'SYSTEM',
          createdAt: at(d!, '12:00'),
        })),
      });
      await o.run('2026-11-10', '12:05');
      await o.run('2026-11-10', '23:30');
      await o.run('2026-11-11', '00:10');
      await o.run('2026-11-11', '12:10');
      expect(await o.days('A', '2026-11-07', '2026-11-10')).toEqual({ '2026-11-07': 'ABSENT', '2026-11-10': 'ABSENT' });
      expect(dateToDay((await o.state()).closedThrough!)).toBe('2026-11-10');
    });
  });

  describe('who gets a row', () => {
    it('nobody for days on which they were not active; approved leave without a row becomes LEAVE', async () => {
      const o = await org('B3EP', {
        // inactive from 4 to 5 November
        I: {
          history: [
            ['ACTIVE', 'INACTIVE', '2026-11-04'],
            ['INACTIVE', 'ACTIVE', '2026-11-06'],
          ],
        },
        L: {},
      });
      await o.closedTo('2026-11-01');
      const leave = (fromDate: string, toDate: string, fromHalf: string | null, amount: number) =>
        h.owner.leaveRequest.create({
          data: {
            id: randomUUID(),
            tenantId: o.tenantId,
            userId: o.id.L!,
            typeCode: 'CL',
            fromDate: D(fromDate),
            toDate: D(toDate),
            fromHalf,
            days: amount,
            dayList: [{ date: fromDate, amount }],
            status: 'APPROVED',
            reason: 'test',
          },
        });
      await leave('2026-11-03', '2026-11-03', null, 1);
      await leave('2026-11-04', '2026-11-04', 'SECOND', 0.5);
      await o.run('2026-11-10', '10:00');
      expect(Object.keys(await o.days('I', '2026-11-02', '2026-11-09'))).toEqual(
        ['02', '03', '06', '07', '08', '09'].map((d) => `2026-11-${d}`),
      );
      const l = await o.rows('L', '2026-11-02', '2026-11-05');
      expect(l.map((r) => [r.source, r.statusCode, r.leaveTypeCode, r.note])).toEqual([
        ['JOB', 'ABSENT', null, null],
        ['LEAVE', 'LEAVE', 'CL', null],
        ['LEAVE', 'LEAVE', 'CL', 'HALF_DAY'],
        ['JOB', 'ABSENT', null, null],
      ]);
    });

    it('an open old day is checked out at once, its message only for yesterday', async () => {
      const o = await org('B3EO', { A: {}, B: {} });
      const open = (who: string, day: string) =>
        h.owner.attendanceDay.create({
          data: {
            id: randomUUID(),
            tenantId: o.tenantId,
            userId: o.id[who]!,
            date: D(day),
            checkInAt: at(day, '09:30'),
            statusCode: 'PRESENT',
          },
        });
      const old = await open('A', '2026-11-03');
      const yesterday = await open('B', '2026-11-09');
      const r = await o.run('2026-11-10', '10:00', ['autoCheckout']);
      expect(r.autoCheckedOut).toBe(2);
      const about = async (id: string) => [
        await h.owner.attendanceEvent.count({ where: { dayId: id, kind: 'AUTO_CHECKOUT' } }),
        await h.owner.auditLog.count({ where: { entityId: id, action: 'attendance.auto_checkout' } }),
        await h.owner.outboxEvent.count({ where: { aggregateId: id } }),
      ];
      expect(await about(old.id)).toEqual([1, 1, 0]);
      expect(await about(yesterday.id)).toEqual([1, 1, 2]);
    });
  });

  describe('stops, and work at the same time', () => {
    const MANY = 1_001;
    const crowd = async (prefix: string) => {
      const o = await org(prefix, { A: {} });
      await h.owner.$executeRaw`
        INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, created_at, updated_at)
        SELECT gen_random_uuid(), ${o.tenantId}::uuid, 'N-' || g, 'N ' || g, '8' || lpad(g::text, 9, '0'),
               '2026-06-01', now() FROM generate_series(2, ${MANY}) g`;
      await h.owner.$executeRaw`
        INSERT INTO user_roles (id, tenant_id, user_id, role_id)
        SELECT gen_random_uuid(), u.tenant_id, u.id, r.id FROM users u JOIN roles r ON r.tenant_id = u.tenant_id
         WHERE u.tenant_id = ${o.tenantId}::uuid AND u.employee_code LIKE 'N-%' AND r.key = 'MARKS'`;
      await o.closedTo('2026-11-02');
      return o;
    };

    it('no time left: every run goes on where the last one stopped, and the audit counts the whole day', async () => {
      const o = await crowd('B3ES');
      svc.limits.runSeconds = 0;
      const seen: number[] = [];
      for (let i = 0; i < 12; i++) {
        await o.run('2026-11-10', `10:${10 + i}`, ['dayCloseCatchUp']);
        seen.push(await h.owner.attendanceDay.count({ where: { tenantId: o.tenantId } }));
        if (i === 0) expect(dateToDay((await o.state()).closedThrough!)).toBe('2026-11-02'); // in the middle of the 3rd
      }
      // chunks of 500, 500 and 1 person
      expect(seen.slice(0, 4)).toEqual([500, 1000, 1001, 1501]);
      const audited = await o.audits('attendance.day_close_caught_up');
      expect(audited.slice(0, 3)).toEqual(
        ['2026-11-03', '2026-11-04', '2026-11-05'].map((date) => ({ date, created: MANY })),
      );
    }, 120_000);

    it('two runs at the same time and a check-in at the same moment: one row per person and day', async () => {
      const o = await crowd('B3EC');
      const other = await org('B3EX', { A: {} });
      clock('2026-11-10', '10:00');
      const me = await login(h, o.T.code, '9000000101');
      const now = new Date();
      const checkIn = h
        .http()
        .post('/api/v1/mobile/sync/push')
        .set(me.headers)
        .send({
          deviceTime: now.toISOString(),
          operations: [
            syncOp({
              entity: 'attendance',
              op: 'CREATE',
              payload: { date: '2026-11-05', checkInLat: 19.99, checkInLng: 73.78 },
              clientTime: at('2026-11-05', '09:30').toISOString(),
            }),
          ],
        });
      const step = () => field.runTenant(o.tenantId, { now, only: ['dayCloseCatchUp'] });
      const [a, b, r] = await Promise.all([step(), step(), checkIn]);
      expect([a.stepsFailed, b.stepsFailed]).toEqual([undefined, undefined]);
      const [days] = await h.owner.$queryRaw<{ n: bigint; people: bigint }[]>`
        SELECT count(*) AS n, count(DISTINCT (user_id, date)) AS people FROM attendance_days
         WHERE tenant_id = ${o.tenantId}::uuid AND deleted_at IS NULL AND date BETWEEN '2026-11-03' AND '2026-11-09'`;
      expect([Number(days!.n), Number(days!.people)]).toEqual([7 * MANY, 7 * MANY]);
      const mine = (await o.rows('A', '2026-11-05', '2026-11-05'))[0]!;
      const status = (r.body.data.results as { status: string }[])[0]!.status;
      // whoever came first: a worked day, or the closed day that refused it
      expect([status, !!mine.checkInAt]).toEqual(mine.checkInAt ? ['ACCEPTED', true] : ['REJECTED', false]);
      expect((await o.audits('attendance.day_close_caught_up')).length).toBe(7);
      // the other organization is not touched
      expect(await other.rows(null, '2026-01-01', '2026-12-31')).toEqual([]);
      expect((await other.state()).closedThrough).toBeNull();
    }, 120_000);

    it('a holiday entered while the step works over its day is not lost', async () => {
      const o = await org('B3EH', { A: {} });
      await o.run('2026-11-10', '10:00');
      clock('2026-11-10', '10:05');
      const admin = await o.admin();
      await o.holiday(admin, '2026-11-09');
      // a second holiday, on an earlier day, comes in after the job read what to do
      const ctx = (svc as unknown as { ctx: { classify: (...a: unknown[]) => Promise<unknown> } }).ctx;
      const real = ctx.classify.bind(ctx);
      let once = false;
      vi.spyOn(ctx, 'classify').mockImplementation(async (...a: unknown[]) => {
        const r = await real(...a);
        if (a[1] === '2026-11-09' && !once) {
          once = true;
          await o.holiday(admin, '2026-11-07');
        }
        return r;
      });
      const r = await field.runTenant(o.tenantId, { now: new Date(), only: ['dayCloseCatchUp'] });
      expect(once).toBe(true);
      expect(r.rowsRecalculated).toBe(2);
      expect(await o.days('A', '2026-11-07', '2026-11-09')).toEqual({
        '2026-11-07': 'HOLIDAY',
        '2026-11-08': 'WEEKLY_OFF',
        '2026-11-09': 'HOLIDAY',
      });
      expect((await o.state()).refreshFrom).toBeNull();
    });
  });

  it('a new calendar for one person from today reads the days again from today, not from the start of the old one', async () => {
    const o = await org('B3EJ', { A: {} });
    const calendars = await Promise.all(
      ['ONE', 'TWO'].map((code) =>
        h.owner.calendar.create({ data: { tenantId: o.tenantId, code, name: code, isDefault: false } }),
      ),
    );
    const mine = { tenantId: o.tenantId, userId: o.id.A! };
    const old = await h.owner.employeeCalendar.create({
      data: { ...mine, calendarId: calendars[0]!.id, effectiveFrom: D('2026-01-01') },
    });
    const day = (n: number) => addDays(todayIn('Asia/Kolkata'), n);
    const asked = async (change: () => Promise<unknown>) => {
      await h.owner.attendanceCloseState.upsert({
        where: { tenantId: o.tenantId },
        create: { tenantId: o.tenantId },
        update: { refreshFrom: null },
      });
      await change();
      const { refreshFrom } = await o.state();
      return refreshFrom && dateToDay(refreshFrom);
    };
    const end = (to: string | null) =>
      h.owner.employeeCalendar.update({ where: { id: old.id }, data: { effectiveTo: to && D(to) } });
    // the old one ends yesterday, the new one begins today
    expect(await asked(() => end(day(-1)))).toBe(day(0));
    expect(
      await asked(() =>
        h.owner.employeeCalendar.create({
          data: { ...mine, calendarId: calendars[1]!.id, effectiveFrom: D(day(0)) },
        }),
      ),
    ).toBe(day(0));
    await h.owner.employeeCalendar.deleteMany({ where: { ...mine, effectiveTo: null } });
    // the end moves back and forth: from the day after the earlier one
    expect(await asked(() => end(day(-10)))).toBe(day(-9));
    expect(await asked(() => end(day(-3)))).toBe(day(-9));
    expect(await asked(() => end(null))).toBe(day(-2));
    // an end still to come changes no closed day
    expect(await asked(() => end(day(5)))).toBeNull();
    // anything else about the row: from its start
    expect(
      await asked(() =>
        h.owner.employeeCalendar.update({ where: { id: old.id }, data: { calendarId: calendars[1]!.id } }),
      ),
    ).toBe('2026-01-01');
  });

  it('the calendar of one person and a new weekly off reach the closed days too; a day to come does nothing', async () => {
    const o = await org('B3EK', { A: {}, B: {} });
    await o.run('2026-11-10', '10:00');
    const today = dateToDay(new Date(Date.now()));
    vi.useRealTimers();
    const other = await h.owner.calendar.create({
      data: {
        tenantId: o.tenantId,
        code: 'MON',
        name: 'Monday off',
        isDefault: false,
      },
    });
    await h.owner.weeklyOff.create({
      data: {
        tenantId: o.tenantId,
        calendarId: other.id,
        weekday: 1,
        weeks: [],
        halfDay: false,
        effectiveFrom: D('2026-11-01'),
      },
    });
    await h.owner.attendanceCloseState.update({ where: { tenantId: o.tenantId }, data: { refreshFrom: null } });
    const later = addDays(new Date().toISOString().slice(0, 10), 30);
    await h.owner.holiday.create({
      data: {
        tenantId: o.tenantId,
        date: D(later),
        name: 'Later',
        typeCode: 'NATIONAL',
        optional: false,
      },
    });
    expect((await o.state()).refreshFrom).toBeNull();
    await h.owner.employeeCalendar.create({
      data: { tenantId: o.tenantId, userId: o.id.A!, calendarId: other.id, effectiveFrom: D('2026-11-08') },
    });
    expect(dateToDay((await o.state()).refreshFrom!)).toBe('2026-11-08');
    expect(today).toBe('2026-11-10');
    expect((await o.run('2026-11-10', '10:10')).rowsRecalculated).toBe(2);
    expect(await o.days('A', '2026-11-08', '2026-11-09')).toEqual({
      '2026-11-08': 'ABSENT',
      '2026-11-09': 'WEEKLY_OFF',
    });
    expect(await o.days('B', '2026-11-08', '2026-11-09')).toEqual({
      '2026-11-08': 'WEEKLY_OFF',
      '2026-11-09': 'ABSENT',
    });
  });
});
