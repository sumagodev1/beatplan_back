import { randomUUID } from 'node:crypto';
import { addDays, dayToDate } from '../../src/common/dates.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { AttendanceContext } from '../../src/attendance/attendance-context.js';
import { AttendanceService } from '../../src/attendance/attendance.service.js';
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
import { weeklyOffAfter } from '../support/weekly-off.js';

/**
 * Phase 10 H1 (PHASE10_TEST_REPORT2.md part 4): a check-in on a day that already has a server row without a check-in
 * (approved leave, day close ABSENT / WEEKLY_OFF / HOLIDAY). The phone may send the id of the row it pulled (older app)
 * or a new id; both are accepted, the leave kept; every other existing id is refused as before. Then check-out, breaks
 * and tracking points of that day are accepted. P10-BF87: status of a day worked although (partly) off.
 */
const api = '/api/v1';
type Res = {
  operationId: string;
  status: string;
  serverRecord?: Record<string, unknown>;
  serverVersion?: number;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
type Kind = 'HALF' | 'FULL' | 'ABSENT' | 'WEEKLY_OFF' | 'HOLIDAY';
const near = { checkInLat: 19.9976, checkInLng: 73.7899 };

describeDb('Phase 10 H1 — check-in over a server row without a check-in', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let fieldB: Session;
  let n = 0;

  const push = async (s: Session, ops: Record<string, unknown>[]) =>
    (await h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations: ops }).expect(200)).body.data
      .results as Res[];
  const checkIn = (date: string, entityId: string = randomUUID(), clientTime = new Date().toISOString()) =>
    syncOp({ entity: 'attendance', op: 'CREATE', entityId, payload: { date, ...near }, clientTime });
  const setPolicy = async (tenantId: string, patch: Record<string, Record<string, unknown>>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    const next: Record<string, unknown> = { ...pd };
    for (const [k, v] of Object.entries(patch)) next[k] = { ...(pd[k] ?? {}), ...v };
    await h.owner.tenant.update({
      where: { id: tenantId },
      data: { policyDefaults: next as Prisma.InputJsonObject, configVersion: { increment: 1 } },
    });
  };
  /** A field employee of A with their own phone session. */
  const person = async () => {
    const mobile = `98765${String(10_000 + ++n).slice(-5)}`;
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        employeeCode: `H1-${n}-${randomUUID().slice(0, 4)}`,
        name: `H1 Tester ${n}`,
        mobile,
        status: 'ACTIVE',
        reportsToUserId: A.managerId,
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId: role.id } });
    return { id: u.id, s: await login(h, A.code, mobile) };
  };
  /** The server's own row of `day` without a check-in (+ the approved leave behind a LEAVE row). */
  const placeholder = async (userId: string, kind: Kind, day: string, half: 'MORNING' | 'AFTERNOON' = 'MORNING') => {
    const leave = kind === 'HALF' || kind === 'FULL';
    if (leave)
      await h.owner.leaveRequest.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId,
          typeCode: 'CASUAL',
          fromDate: dayToDate(day),
          toDate: dayToDate(day),
          // MORNING off = toHalf FIRST on the last day; AFTERNOON off = fromHalf SECOND on the first day
          fromHalf: kind === 'HALF' && half === 'AFTERNOON' ? 'SECOND' : null,
          toHalf: kind === 'HALF' && half === 'MORNING' ? 'FIRST' : null,
          days: kind === 'HALF' ? 0.5 : 1,
          status: 'APPROVED',
          reason: 'H1 test',
        },
      });
    const code = leave ? 'LEAVE' : kind;
    return h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId,
        date: dayToDate(day),
        source: leave ? 'LEAVE' : kind === 'ABSENT' ? 'JOB' : 'CALENDAR',
        statusCode: code,
        statusCodes: [code],
        leaveTypeCode: leave ? 'CASUAL' : null,
        workedMinutes: kind === 'ABSENT' ? 0 : null,
        version: 2,
      },
    });
  };
  const live = (userId: string, day: string) =>
    h.owner.attendanceDay.findMany({ where: { userId, date: dayToDate(day), deletedAt: null } });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'H1A');
    // the rules of a working day are checked on today: a working day on every weekday the suite runs
    await weeklyOffAfter(h, A.tenantId, A.today);
    B = await seedTestTenant(h, 'H1B');
    fieldB = await login(h, B.code);
    for (const t of [A.tenantId, B.tenantId])
      await setPolicy(t, {
        attendance: { geofenceRequired: false, selfieRequired: false, offlineAllowed: true, trackBreaks: true },
        gps: { trackingDays: 'ALL_DAYS', trackingStart: '00:00', trackingEnd: '23:59', workWindowOnly: true },
      });
  });
  afterAll(async () => h?.close());

  describe.each<Kind>(['HALF', 'FULL', 'ABSENT', 'WEEKLY_OFF', 'HOLIDAY'])('%s row of today', (kind) => {
    it('the same id: accepted in place — id kept, version bumped, leave kept, event + audit', async () => {
      const p = await person();
      const ph = await placeholder(p.id, kind, A.today);
      const op = checkIn(A.today, ph.id);
      const [r] = await push(p.s, [op]);
      // before the fix: REJECTED DUPLICATE "Record already exists"
      expect(r!.status, JSON.stringify(r)).toBe('ACCEPTED');
      expect(r!.serverRecord).toMatchObject({ id: ph.id, date: A.today, source: 'SYNC' });
      expect(r!.serverRecord!.checkInAt).toBeTruthy();
      const rows = await live(p.id, A.today);
      expect(rows.map((x) => x.id)).toEqual([ph.id]);
      expect(rows[0]!.version).toBeGreaterThan(ph.version);
      expect(rows[0]!.leaveTypeCode).toBe(kind === 'HALF' || kind === 'FULL' ? 'CASUAL' : null);
      // the leave stays a status code; weekly off / holiday come from the calendar (rules test below), not the row
      if (kind === 'HALF' || kind === 'FULL') expect(rows[0]!.statusCodes).toContain('LEAVE');
      expect(rows[0]!.statusCodes).not.toContain('ABSENT');
      const ev = await h.owner.attendanceEvent.findMany({ where: { dayId: ph.id, kind: 'CHECK_IN' } });
      expect(ev).toHaveLength(1);
      expect(ev[0]!.data).toMatchObject({ replaced: ph.id, inPlace: true });
      const audit = await h.owner.auditLog.findFirstOrThrow({
        where: { tenantId: A.tenantId, action: 'attendance.check_in', entityId: ph.id },
      });
      expect(audit.before).toMatchObject({ id: ph.id, checkInAt: null });
      // replay of the same operation: the first result, nothing new
      const [again] = await push(p.s, [op]);
      expect(again!.status).toBe('DUPLICATE_ALREADY_PROCESSED');
      expect(await h.owner.attendanceEvent.count({ where: { dayId: ph.id, kind: 'CHECK_IN' } })).toBe(1);
      expect((await live(p.id, A.today)).map((x) => x.version)).toEqual([rows[0]!.version]);
    });

    it('a new id: the placeholder is replaced (tombstone), the leave kept on the new row', async () => {
      const p = await person();
      const ph = await placeholder(p.id, kind, A.today);
      const [r] = await push(p.s, [checkIn(A.today)]);
      expect(r!.status, JSON.stringify(r)).toBe('ACCEPTED');
      const rows = await live(p.id, A.today);
      expect(rows.map((x) => x.id)).toEqual([r!.serverRecord!.id]);
      expect(rows[0]!.leaveTypeCode).toBe(kind === 'HALF' || kind === 'FULL' ? 'CASUAL' : null);
      expect((await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: ph.id } })).deletedAt).not.toBeNull();
      // the removed placeholder's id (review H1 #4: an own removed placeholder could take a check-in again): the day has
      // its check-in now → the date answer, with the live row
      const [dup] = await push(p.s, [checkIn(A.today, ph.id)]);
      expect(dup!).toMatchObject({
        status: 'REJECTED',
        error: {
          code: 'DUPLICATE',
          message: 'Attendance already marked for this date',
          details: { reason: 'ALREADY_CHECKED_IN', date: A.today, dayId: r!.serverRecord!.id },
        },
      });
      expect(await live(p.id, A.today)).toHaveLength(1);
    });
  });

  it('half-day leave: then breaks, check-out (also from an old base version) and tracking points are accepted', async () => {
    const p = await person();
    const ph = await placeholder(p.id, 'HALF', A.today, 'AFTERNOON');
    // tracking: consent; points sent while the day has no check-in are not stored — what the phone is told
    const cfg = (await h.http().get(`${api}/mobile/tracking/config`).set(p.s.headers).expect(200)).body.data;
    await h
      .http()
      .post(`${api}/mobile/tracking/consent`)
      .set({ ...p.s.headers, 'Idempotency-Key': randomUUID() })
      .send({ disclosureVersion: cfg.consent.disclosureVersion, policyHash: cfg.consent.policyHash })
      .expect(200);
    const early = randomUUID();
    const none = (
      await h
        .http()
        .post(`${api}/mobile/tracking/batches`)
        .set({ ...p.s.headers, 'Idempotency-Key': early })
        .send({
          batchId: early,
          deviceTime: new Date().toISOString(),
          samples: [5, 4, 3, 2, 1].map((i) => ({
            recordedAt: new Date(Date.now() - i * 1000).toISOString(),
            lat: 19.99,
            lng: 73.78 + i / 10_000,
            accuracyM: 10,
          })),
        })
        .expect(200)
    ).body.data;
    expect(none).toMatchObject({
      received: 5,
      stored: 0,
      dropped: { outsideWorkWindow: 5, modeDisabled: 0, inaccurate: 0, duplicate: 0, future: 0, tooOld: 0 },
      active: false,
      inactiveReason: 'NOT_CHECKED_IN',
    });
    const [ci] = await push(p.s, [checkIn(A.today, ph.id)]);
    expect(ci!.status).toBe('ACCEPTED');
    const v = ci!.serverVersion ?? (ci!.serverRecord!.version as number);
    const batchId = randomUUID();
    const t0 = Date.parse(ci!.serverRecord!.checkInAt as string);
    // five points taken after the check-in
    await new Promise((r) => setTimeout(r, 1500));
    const samples = [1, 2, 3, 4, 5].map((i) => ({
      recordedAt: new Date(t0 + i * 200).toISOString(),
      lat: 19.9976 + i / 10_000,
      lng: 73.7899,
      accuracyM: 10,
    }));
    const tr = (
      await h
        .http()
        .post(`${api}/mobile/tracking/batches`)
        .set({ ...p.s.headers, 'Idempotency-Key': batchId })
        .send({ batchId, deviceTime: new Date().toISOString(), samples })
        .expect(200)
    ).body.data;
    // before the fix the day had no check-in: received 5, stored 0, dropped.outsideWorkWindow 5, NOT_CHECKED_IN
    expect(tr, JSON.stringify(tr)).toMatchObject({ received: 5, active: true, inactiveReason: null });
    expect(tr.stored + tr.dropped.duplicate, JSON.stringify(tr)).toBe(5);
    expect(tr.stored).toBeGreaterThanOrEqual(1);
    const act = (action: string, base: number) =>
      syncOp({ entity: 'attendance', entityId: ph.id, op: 'ACTION', action, baseVersion: base, payload: {} });
    const [b1] = await push(p.s, [act('break_start', v)]);
    expect(b1!.status, JSON.stringify(b1)).toBe('ACCEPTED');
    const [b2] = await push(p.s, [act('break_end', b1!.serverVersion ?? (b1!.serverRecord!.version as number))]);
    expect(b2!.status, JSON.stringify(b2)).toBe('ACCEPTED');
    // an older phone still holds the placeholder's version: its own open day accepts the stale base
    const [co] = await push(p.s, [
      syncOp({
        entity: 'attendance',
        entityId: ph.id,
        op: 'UPDATE',
        baseVersion: ph.version,
        payload: { checkOut: true, checkOutLat: 19.99, checkOutLng: 73.78 },
      }),
    ]);
    expect(co!.status, JSON.stringify(co)).toBe('ACCEPTED');
    expect(co!.serverRecord!.checkOutAt).toBeTruthy();
    const row = (await live(p.id, A.today))[0]!;
    expect(row).toMatchObject({ id: ph.id, leaveTypeCode: 'CASUAL' });
    expect(row.statusCodes).toContain('LEAVE');
    expect(row.workedMinutes).not.toBeNull();
  });

  it('every other existing id stays refused exactly as before; nothing new is revealed', async () => {
    const me = await person();
    const other = await person();
    // another person's placeholder of today
    const theirs = await placeholder(other.id, 'ABSENT', A.today);
    const [a] = await push(me.s, [checkIn(A.today, theirs.id)]);
    expect(a!).toMatchObject({ status: 'REJECTED', error: { code: 'DUPLICATE', message: 'Record already exists' } });
    expect(a!.error!.details ?? null).toBeNull();
    // another organization's row (invisible): the same answer
    const [bIn] = await push(fieldB, [checkIn(B.today)]);
    expect(bIn!.status).toBe('ACCEPTED');
    const [x] = await push(me.s, [checkIn(A.today, bIn!.serverRecord!.id as string)]);
    expect(x!).toMatchObject({ status: 'REJECTED', error: { code: 'DUPLICATE', message: 'Record already exists' } });
    expect(x!.error!.details ?? null).toBeNull();
    // my own row of another date
    const yesterday = await placeholder(me.id, 'ABSENT', addDays(A.today, -1));
    const [y] = await push(me.s, [checkIn(A.today, yesterday.id)]);
    expect(y!).toMatchObject({ status: 'REJECTED', error: { code: 'DUPLICATE', message: 'Record already exists' } });
    // nothing written for any of them
    expect(await live(me.id, A.today)).toEqual([]);
    expect((await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: theirs.id } })).checkInAt).toBeNull();
  });

  it('a CORRECTION row and a past closed day stay refused (same id and new id)', async () => {
    const p = await person();
    const corr = await h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId: p.id,
        date: dayToDate(A.today),
        source: 'CORRECTION',
        statusCode: 'PRESENT',
        statusCodes: ['PRESENT'],
        flags: ['CORRECTED'],
      },
    });
    // review H1 #5: marked present by a correction without times → its own reason, with its own id or a new one
    for (const id of [corr.id, randomUUID()]) {
      const [s1] = await push(p.s, [checkIn(A.today, id)]);
      expect(s1!).toMatchObject({
        status: 'REJECTED',
        error: {
          code: 'DUPLICATE',
          message: 'Attendance for this date was marked by a correction. Request a correction with your times instead.',
          details: { reason: 'MARKED_BY_CORRECTION', date: A.today, dayId: corr.id },
        },
      });
    }
    // a correction WITH a check-in time stays ALREADY_CHECKED_IN
    const corrIn = new Date(Date.now() - 3_600_000);
    await h.owner.attendanceDay.update({ where: { id: corr.id }, data: { checkInAt: corrIn } });
    for (const id of [corr.id, randomUUID()]) {
      const [s2] = await push(p.s, [checkIn(A.today, id)]);
      expect(s2!).toMatchObject({
        status: 'REJECTED',
        error: { code: 'DUPLICATE', details: { reason: 'ALREADY_CHECKED_IN', date: A.today, dayId: corr.id } },
      });
    }
    expect(await h.owner.attendanceEvent.count({ where: { dayId: corr.id, kind: 'CHECK_IN' } })).toBe(0);
    // a past day closed ABSENT: an offline check-in of that day, with its id or a new one → DAY_CLOSED
    const day = addDays(A.today, -2);
    const closed = await placeholder(p.id, 'ABSENT', day);
    const at = new Date(`${day}T10:00:00+05:30`).toISOString();
    for (const id of [closed.id, randomUUID()]) {
      const [r] = await push(p.s, [checkIn(day, id, at)]);
      expect(r!, JSON.stringify(r)).toMatchObject({
        status: 'REJECTED',
        error: { details: { reason: 'DAY_CLOSED', dayId: closed.id } },
      });
    }
    expect((await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: closed.id } })).checkInAt).toBeNull();
    expect((await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: corr.id } })).checkInAt).toEqual(corrIn);
  });

  it('a check-in over a real check-in names the day (ALREADY_CHECKED_IN)', async () => {
    const p = await person();
    const [first] = await push(p.s, [checkIn(A.today)]);
    expect(first!.status).toBe('ACCEPTED');
    const [second] = await push(p.s, [checkIn(A.today)]);
    expect(second!).toMatchObject({
      status: 'REJECTED',
      error: {
        code: 'DUPLICATE',
        message: 'Attendance already marked for this date',
        details: { reason: 'ALREADY_CHECKED_IN', date: A.today, dayId: first!.serverRecord!.id },
      },
    });
  });

  it('two approved half days of the same date (morning + afternoon, different types) make a FULL day; stable type', async () => {
    const ctx = h.app.get(AttendanceContext);
    const prisma = h.app.get(PrismaService);
    const u = await person();
    const d = addDays(A.today, 20);
    const half = async (typeCode: string, part: 'MORNING' | 'AFTERNOON', createdAt: Date) =>
      h.owner.leaveRequest.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: u.id,
          typeCode,
          fromDate: dayToDate(d),
          toDate: dayToDate(d),
          fromHalf: part === 'AFTERNOON' ? 'SECOND' : null,
          toHalf: part === 'MORNING' ? 'FIRST' : null,
          days: 0.5,
          status: 'APPROVED',
          reason: 'two halves',
          createdAt,
        },
      });
    // the later-created request first in insertion order: the answer must not depend on the row order
    await half('SICK', 'AFTERNOON', new Date(Date.now() - 1000));
    await half('CASUAL', 'MORNING', new Date(Date.now() - 60_000));
    for (let i = 0; i < 3; i++) {
      const leave = await prisma.withTenant(
        A.tenantId,
        async (tx) => (await ctx.classify(tx, d, [u.id])).get(u.id)!.leave,
      );
      // before the fix: the first row only → MORNING or AFTERNOON
      expect(leave).toEqual({ part: 'FULL', typeCode: 'CASUAL' });
    }
    // one half alone stays a half
    await h.owner.leaveRequest.updateMany({ where: { userId: u.id, typeCode: 'SICK' }, data: { status: 'CANCELLED' } });
    const one = await prisma.withTenant(A.tenantId, async (tx) => (await ctx.classify(tx, d, [u.id])).get(u.id)!.leave);
    expect(one).toEqual({ part: 'MORNING', typeCode: 'CASUAL' });
  });

  it('P10-BF87 status rules: half-day leave, full-day leave worked, weekly off / holiday, late check-in on a closed day', async () => {
    const ctx = h.app.get(AttendanceContext);
    const att = h.app.get(AttendanceService);
    const prisma = h.app.get(PrismaService);
    const u = await person();
    const dAm = addDays(A.today, 10);
    const dPm = addDays(A.today, 11);
    const dFull = addDays(A.today, 12);
    for (const [d, kind, half] of [
      [dAm, 'HALF', 'MORNING'],
      [dPm, 'HALF', 'AFTERNOON'],
      [dFull, 'FULL', 'MORNING'],
    ] as const)
      await h.owner.leaveRequest.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: u.id,
          typeCode: 'CASUAL',
          fromDate: dayToDate(d),
          toDate: dayToDate(d),
          fromHalf: kind === 'HALF' && half === 'AFTERNOON' ? 'SECOND' : null,
          toHalf: kind === 'HALF' && half === 'MORNING' ? 'FIRST' : null,
          days: kind === 'HALF' ? 0.5 : 1,
          status: 'APPROVED',
          reason: 'rules',
        },
      });
    const rows = await prisma.withTenant(A.tenantId, async (tx) => {
      const tz = await ctx.tz(tx, A.tenantId);
      const policy = await ctx.policyOf(tx, A.tenantId, u.id);
      const masters = await ctx.masters(tx);
      const out: Record<string, unknown>[] = [];
      const at = (d: string, hhmm: string) => new Date(`${d}T${hhmm}:00+05:30`);
      const run = async (
        name: string,
        d: string,
        inT: string,
        outT: string | null,
        cls?: (c: Awaited<ReturnType<typeof ctx.classify>> extends Map<string, infer C> ? C : never) => unknown,
        source = 'SYNC',
      ) => {
        let c = (await ctx.classify(tx, d, [u.id])).get(u.id)!;
        if (cls) c = cls(c) as typeof c;
        const checkInAt = at(d, inT);
        let checkOutAt = outT ? at(d, outT) : null;
        if (outT === 'AUTO')
          checkOutAt = att.autoCheckoutAt({ date: dayToDate(d), checkInAt, expectedEnd: null }, policy, tz).at;
        const st = ctx.statusFields(
          {
            date: dayToDate(d),
            source,
            checkInAt,
            checkOutAt,
            breakMinutes: 0,
            workTypeCode: null,
            flags: [],
            statusCode: null,
          },
          { tz, policy, masters, cls: c, closed: !!checkOutAt },
        )!;
        const w = ctx.window(d, c, tz, policy);
        out.push({
          name,
          window: `${w.start.toISOString()}–${w.end.toISOString()}`,
          leave: c.leave?.part ?? null,
          in: inT,
          out: checkOutAt?.toISOString() ?? null,
          statusCode: st.statusCode,
          statusCodes: st.statusCodes,
          lateMinutes: st.lateMinutes,
          earlyExitMinutes: st.earlyExitMinutes,
          workedMinutes: st.workedMinutes,
          expectedStart: st.expectedStart.toISOString(),
          expectedEnd: st.expectedEnd.toISOString(),
        });
        return { st, w };
      };
      // the policy / shift window of the tenant decides the numbers below; read them from the window
      const am = await run('morning leave, in 14:30, out 18:30', dAm, '14:30', '18:30');
      const pm = await run('afternoon leave, in 09:40, out 13:00', dPm, '09:40', '13:00');
      const pmShort = await run('afternoon leave, in 09:40, out 10:30', dPm, '09:40', '10:30');
      const full = await run('full-day leave worked, in 11:00, out 19:00', dFull, '11:00', '19:00');
      const wo = await run('weekly off worked, in 11:00, out 15:00', A.today, '11:00', '15:00', (c) => ({
        ...c,
        nonWorking: { kind: 'WEEKLY_OFF', label: null },
      }));
      const hol = await run('holiday worked, in 11:00, open', A.today, '11:00', null, (c) => ({
        ...c,
        nonWorking: { kind: 'HOLIDAY', label: 'Test' },
      }));
      const absent = await run('working day closed ABSENT, in 23:29, auto check-out', A.today, '23:29', 'AUTO');
      return { am, pm, pmShort, full, wo, hol, absent, out };
    });
    process.stdout.write(`P10-BF87 status results\n${JSON.stringify(rows.out, null, 1)}\n`);
    const mid = (w: { start: Date; end: Date }) => new Date((w.start.getTime() + w.end.getTime()) / 2);
    // morning off: the expected window is the afternoon half
    expect(rows.am.st.expectedStart.getTime()).toBe(mid(rows.am.w).getTime());
    expect(rows.am.st.statusCodes).toContain('LEAVE');
    expect(rows.am.st.workedMinutes).toBe(240);
    // afternoon off: the morning half; 3 h 20 worked ≥ half of fullDayMinHours (4 h)? no → HALF_DAY; 50 min → ABSENT
    expect(rows.pm.st.expectedEnd.getTime()).toBe(mid(rows.pm.w).getTime());
    expect(rows.pm.st.statusCodes).toContain('LEAVE');
    expect(rows.pmShort.st.statusCode).toBe('ABSENT');
    // full-day leave / weekly off / holiday worked: no late, no early exit, no half-day by hours; the off kind kept
    for (const [r, off] of [
      [rows.full, 'LEAVE'],
      [rows.wo, 'WEEKLY_OFF'],
      [rows.hol, 'HOLIDAY'],
    ] as const) {
      expect(r.st.statusCode).toBe('PRESENT');
      expect(r.st.statusCodes).toEqual(['PRESENT', off]);
      expect(r.st.lateMinutes).toBeNull();
      expect(r.st.earlyExitMinutes).toBeNull();
    }
    expect(rows.full.st.workedMinutes).toBe(480);
    expect(rows.wo.st.workedMinutes).toBe(240);
    expect(rows.hol.st.workedMinutes).toBeNull();
    // a working day: a check-in at 23:29 is late (from the window start); the auto check-out closes it a full day later
    expect(rows.absent.st.statusCodes).toContain('LATE');
    expect(rows.absent.st.lateMinutes).toBeGreaterThan(0);
  });
});
