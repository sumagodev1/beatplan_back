import { randomUUID } from 'node:crypto';
import { addDays, dayToDate, localTimeIn, startOfDayIn } from '../../src/common/dates.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { AttendanceContext } from '../../src/attendance/attendance-context.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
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
import { weeklyOffAfter } from '../support/weekly-off.js';

/**
 * Review of the H1 fix (PHASE10_CODE_REVIEW3.md "H1 fix", server items 2, 3, 4, 5, 8 and the route question of 6):
 * #2 register totals count every day once (attended / absent / leave / weeklyOff / holiday) + halfDayLeave and
 * workedOnOffDay; #3 approving / cancelling leave after the work recomputes the worked day — the same as when the leave
 * came first; #4 a check-in and a leave decision of the same day never overwrite each other; #5 a day marked by a
 * correction without times has its own refusal and takes real times through a correction; #8 a day the leave does
 * not charge is not leave; #6 a corrected day takes that day's route points.
 */
const api = '/api/v1';
const TZ = 'Asia/Kolkata';
type Res = {
  status: string;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
const near = { checkInLat: 19.9976, checkInLng: 73.7899 };

describeDb('Phase 10 — H1 review: totals, leave after work, races, corrections, uncharged days', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  /** the weekly off of the organization, never today (`weeklyOffAfter`): leave is asked for today */
  let isOff: (day: string) => boolean;
  let admin: WebSession;
  let mgr: WebSession;
  let n = 0;

  /** a push with the phone clock (deviceTime): the recorded time is the operation's clientTime */
  const push = async (s: Session, ops: Record<string, unknown>[]) =>
    (
      await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set(s.headers)
        .send({ operations: ops, deviceTime: new Date().toISOString() })
        .expect(200)
    ).body.data.results as Res[];
  const checkIn = (date: string, at: Date, entityId: string = randomUUID()) =>
    syncOp({ entity: 'attendance', op: 'CREATE', entityId, payload: { date, ...near }, clientTime: at.toISOString() });
  const checkOut = (dayId: string, baseVersion: number, at: Date) =>
    syncOp({
      entity: 'attendance',
      entityId: dayId,
      op: 'UPDATE',
      baseVersion,
      payload: { checkOut: true },
      clientTime: at.toISOString(),
    });
  const web = (m: 'post' | 'get', path: string, body?: object, s: WebSession = admin) => {
    const r = h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body ? r.send(body) : r;
  };
  const person = async () => {
    const mobile = `98764${String(10_000 + ++n).slice(-5)}`;
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        employeeCode: `HR-${n}-${randomUUID().slice(0, 4)}`,
        name: `H1 Review ${n}`,
        mobile,
        status: 'ACTIVE',
        // Phase 11 B4b: a person of long standing — a day before the first day is no working day (§2.4, §2.9)
        createdAt: new Date(Date.now() - 90 * 86_400_000),
        reportsToUserId: A.managerId,
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId: role.id } });
    // placed where the seeded field employee is (the manager's scope and approval routing)
    for (const a of await h.owner.nodeUserAssignment.findMany({
      where: { tenantId: A.tenantId, userId: A.userId, effectiveTo: null },
    }))
      await h.owner.nodeUserAssignment.create({
        data: {
          tenantId: A.tenantId,
          treeKey: a.treeKey,
          nodeId: a.nodeId,
          userId: u.id,
          roleId: a.roleId,
          isPrimary: a.isPrimary,
          effectiveFrom: a.effectiveFrom,
        },
      });
    const adj = await web('post', '/admin/leave/balances/adjust', {
      userId: u.id,
      typeCode: 'CASUAL',
      year: Number(A.today.slice(0, 4)),
      delta: 10,
      reason: 'Opening',
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(200);
    return { id: u.id, s: await login(h, A.code, mobile) };
  };
  type Person = Awaited<ReturnType<typeof person>>;
  /** The employee applies for one day of leave on the phone (HALF = the morning off). */
  const leave = async (p: Person, day: string, part: 'HALF' | 'FULL') => {
    const res = await h
      .http()
      .post(`${api}/mobile/leave/requests`)
      .set({ ...p.s.headers, 'Idempotency-Key': randomUUID() })
      .send({ typeCode: 'CASUAL', fromDate: day, toDate: day, toHalf: part === 'HALF' ? 'FIRST' : null, reason: 'H1' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'PENDING', days: part === 'HALF' ? 0.5 : 1 });
    return res.body.data as { id: string };
  };
  /** An approved leave row written directly (register totals / classification only, no decision flow). */
  const approvedRow = (userId: string, day: string, part: 'HALF' | 'FULL') =>
    h.owner.leaveRequest.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId,
        typeCode: 'CASUAL',
        fromDate: dayToDate(day),
        toDate: dayToDate(day),
        toHalf: part === 'HALF' ? 'FIRST' : null,
        days: part === 'HALF' ? 0.5 : 1,
        dayList: [{ date: day, amount: part === 'HALF' ? 0.5 : 1 }],
        status: 'APPROVED',
        reason: 'H1 review',
      },
    });
  /** The manager approves: in the approvals inbox when a rule routes it, else the direct decision. */
  const approveCall = async (id: string) => {
    const r = await h.owner.leaveRequest.findUniqueOrThrow({ where: { id } });
    if (!r.approvalRequestId)
      return web('post', `/admin/leave/requests/${id}/decision`, { decision: 'APPROVE', version: r.version }, mgr);
    const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: r.approvalRequestId } });
    return web(
      'post',
      `/approvals/requests/${rq.id}/actions`,
      { action: 'APPROVE', version: rq.version, operationId: randomUUID() },
      mgr,
    );
  };
  const decide = async (id: string) => {
    const res = await approveCall(id);
    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
    expect((await h.owner.leaveRequest.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED');
  };
  const cancelCall = async (id: string) => {
    const r = await h.owner.leaveRequest.findUniqueOrThrow({ where: { id } });
    return web('post', `/admin/leave/requests/${id}/cancel`, { version: r.version, comment: 'Not needed' }, mgr);
  };
  const cancel = async (id: string) => {
    const res = await cancelCall(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const live = (userId: string, day: string) =>
    h.owner.attendanceDay.findMany({ where: { userId, date: dayToDate(day), deletedAt: null } });
  /**
   * today's work: in at T, out half-way to now (any hour of the day). The server corrects the phone clock by the
   * measured skew (a few ms), so the times sit 30 s / 45 s into their minute: every minute count is the same for every
   * push.
   */
  const times = () => {
    const now = Date.now();
    const minute = (ms: number) => Math.floor(ms / 60_000) * 60_000;
    const tIn = new Date(minute(Math.max(startOfDayIn(A.today, TZ).getTime() + 60_000, now - 3 * 3_600_000)) + 30_000);
    const tOut = new Date(Math.min(minute(tIn.getTime() + (now - tIn.getTime()) / 2) + 45_000, now - 1_000));
    return { tIn, tOut };
  };
  const work = async (p: { id: string; s: Session }, t: { tIn: Date; tOut: Date }, entityId?: string) => {
    const [i] = await push(p.s, [checkIn(A.today, t.tIn, entityId)]);
    expect(i!.status, JSON.stringify(i)).toBe('ACCEPTED');
    const row = (await live(p.id, A.today))[0]!;
    const [o] = await push(p.s, [checkOut(row.id, row.version, t.tOut)]);
    expect(o!.status, JSON.stringify(o)).toBe('ACCEPTED');
  };
  const snap = async (userId: string) => {
    const rows = await live(userId, A.today);
    expect(rows).toHaveLength(1);
    const d = rows[0]!;
    return {
      // to the second: the skew correction moves the recorded time by milliseconds
      checkInAt: d.checkInAt?.toISOString().slice(0, 19),
      checkOutAt: d.checkOutAt?.toISOString().slice(0, 19),
      statusCode: d.statusCode,
      statusCodes: d.statusCodes,
      lateMinutes: d.lateMinutes,
      earlyExitMinutes: d.earlyExitMinutes,
      workedMinutes: d.workedMinutes,
      leaveTypeCode: d.leaveTypeCode,
    };
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'H1R');
    isOff = await weeklyOffAfter(h, A.tenantId, A.today);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: {
          ...pd,
          attendance: {
            ...(pd.attendance ?? {}),
            geofenceRequired: false,
            selfieRequired: false,
            offlineAllowed: true,
            trackBreaks: true,
          },
          gps: { ...(pd.gps ?? {}), trackingDays: 'ALL_DAYS', trackingStart: '00:00', trackingEnd: '23:59' },
        },
        configVersion: { increment: 1 },
      },
    });
  });
  afterAll(async () => h?.close());

  describe('#3 leave decided after the work: the same day as when the leave came first', () => {
    it.each<'HALF' | 'FULL'>(['HALF', 'FULL'])(
      '%s-day leave approved before / after check-in and check-out',
      async (part) => {
        const t = times();
        const first = await person();
        await decide((await leave(first, A.today, part)).id);
        await work(first, t);
        const after = await person();
        const lr = await leave(after, A.today, part);
        await work(after, t);
        const before = (await live(after.id, A.today))[0]!;
        await decide(lr.id);
        const a = await snap(first.id);
        // before the fix: the worked day kept its status without the leave (no LEAVE, no leaveTypeCode)
        expect(await snap(after.id)).toEqual(a);
        expect(a.statusCodes).toContain('LEAVE');
        expect(a.leaveTypeCode).toBe('CASUAL');
        // the worked day: version bumped (the phone pulls it), event + audit
        const now = (await live(after.id, A.today))[0]!;
        expect(now.id).toBe(before.id);
        expect(now.version).toBeGreaterThan(before.version);
        expect(
          await h.owner.attendanceEvent.count({ where: { dayId: now.id, kind: 'LEAVE_APPLIED', source: 'LEAVE' } }),
        ).toBe(1);
        expect(
          await h.owner.auditLog.findFirst({ where: { action: 'attendance.leave_recomputed', entityId: now.id } }),
        ).toMatchObject({ after: expect.objectContaining({ leaveTypeCode: 'CASUAL', leaveRequestId: lr.id }) });
      },
    );

    it('cancelled leave: before the work, after the work, or approved after the work then cancelled — all as no leave', async () => {
      const t = times();
      const none = await person();
      await work(none, t);
      const ref = await snap(none.id);
      expect(ref.statusCodes).not.toContain('LEAVE');
      expect(ref.leaveTypeCode).toBeNull();
      // approve → cancel → work
      const c1 = await person();
      const l1 = await leave(c1, A.today, 'FULL');
      await decide(l1.id);
      await cancel(l1.id);
      await work(c1, t);
      // approve → work → cancel
      const c2 = await person();
      const l2 = await leave(c2, A.today, 'FULL');
      await decide(l2.id);
      await work(c2, t);
      const mid = (await live(c2.id, A.today))[0]!;
      await cancel(l2.id);
      // work → approve → cancel
      const c3 = await person();
      const l3 = await leave(c3, A.today, 'HALF');
      await work(c3, t);
      await decide(l3.id);
      await cancel(l3.id);
      for (const c of [c1, c2, c3]) expect(await snap(c.id), c.id).toEqual(ref);
      const end = (await live(c2.id, A.today))[0]!;
      expect(end.id).toBe(mid.id);
      expect(end.version).toBeGreaterThan(mid.version);
      expect(await h.owner.attendanceEvent.count({ where: { dayId: end.id, kind: 'LEAVE_REMOVED' } })).toBe(1);
    });
  });

  describe('#4 one writer per person and day', () => {
    it('two parallel check-ins with the same row id (two operations): exactly one accepted, one CHECK_IN event', async () => {
      for (let i = 0; i < 3; i++) {
        const p = await person();
        const lr = await leave(p, A.today, 'HALF');
        await decide(lr.id);
        const ph = (await live(p.id, A.today))[0]!;
        expect(ph.source).toBe('LEAVE');
        const t = new Date();
        const [r1, r2] = await Promise.all([
          push(p.s, [checkIn(A.today, t, ph.id)]),
          push(p.s, [checkIn(A.today, t, ph.id)]),
        ]);
        const all = [r1[0]!, r2[0]!];
        expect(
          all.filter((r) => r.status === 'ACCEPTED'),
          JSON.stringify(all),
        ).toHaveLength(1);
        expect(all.filter((r) => r.status === 'REJECTED' && r.error?.code === 'DUPLICATE')).toHaveLength(1);
        const rows = await live(p.id, A.today);
        expect(rows.map((r) => r.id)).toEqual([ph.id]);
        expect(rows[0]!.checkInAt).not.toBeNull();
        expect(await h.owner.attendanceEvent.count({ where: { dayId: ph.id, kind: 'CHECK_IN' } })).toBe(1);
      }
    });

    it('a leave cancel racing a check-in on its LEAVE row: the check-in survives, without the leave', async () => {
      for (let i = 0; i < 3; i++) {
        const p = await person();
        const lr = await leave(p, A.today, 'FULL');
        await decide(lr.id);
        const ph = (await live(p.id, A.today))[0]!;
        const [res, out] = await Promise.all([cancelCall(lr.id), push(p.s, [checkIn(A.today, new Date(), ph.id)])]);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        // before the fix: when the cancel removed the row first, the check-in on its id was refused (DUPLICATE)
        expect(out[0]!.status, JSON.stringify(out[0])).toBe('ACCEPTED');
        const rows = await live(p.id, A.today);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: ph.id, leaveTypeCode: null });
        expect(rows[0]!.checkInAt).not.toBeNull();
        expect(rows[0]!.statusCodes).not.toContain('LEAVE');
        expect(await h.owner.attendanceEvent.count({ where: { dayId: ph.id, kind: 'CHECK_IN' } })).toBe(1);
      }
    });

    it('a leave approval racing a check-in: the check-in survives, with the leave', async () => {
      for (let i = 0; i < 3; i++) {
        const p = await person();
        const lr = await leave(p, A.today, 'HALF');
        const [res, out] = await Promise.all([approveCall(lr.id), push(p.s, [checkIn(A.today, new Date())])]);
        expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
        expect(out[0]!.status, JSON.stringify(out[0])).toBe('ACCEPTED');
        const rows = await live(p.id, A.today);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.checkInAt).not.toBeNull();
        expect(rows[0]).toMatchObject({ leaveTypeCode: 'CASUAL' });
        expect(rows[0]!.statusCodes).toContain('LEAVE');
      }
    });
  });

  describe('#5 a day marked present by a correction without times', () => {
    it('check-in → MARKED_BY_CORRECTION; a correction with times lands on that row; the day then takes its route points (#6)', async () => {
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
      const [r] = await push(p.s, [checkIn(A.today, new Date())]);
      expect(r).toMatchObject({
        status: 'REJECTED',
        error: { code: 'DUPLICATE', details: { reason: 'MARKED_BY_CORRECTION', date: A.today, dayId: corr.id } },
      });
      const { tIn, tOut } = times();
      const cfg = (await h.http().get(`${api}/mobile/tracking/config`).set(p.s.headers).expect(200)).body.data;
      expect(cfg).toMatchObject({ rawRetentionDays: 90 });
      await h
        .http()
        .post(`${api}/mobile/tracking/consent`)
        .set({ ...p.s.headers, 'Idempotency-Key': randomUUID() })
        .send({ disclosureVersion: cfg.consent.disclosureVersion, policyHash: cfg.consent.policyHash })
        .expect(200);
      // route points of the real work: refused while the day has no times (nothing kept on the server)
      const samples = [0.25, 0.5, 0.75].map((f, i) => ({
        recordedAt: new Date(tIn.getTime() + f * (tOut.getTime() - tIn.getTime())).toISOString(),
        lat: 19.99 + i / 1000,
        lng: 73.78 + i / 1000,
        accuracyM: 10,
      }));
      const batch = async () => {
        const batchId = randomUUID();
        return (
          await h
            .http()
            .post(`${api}/mobile/tracking/batches`)
            .set({ ...p.s.headers, 'Idempotency-Key': batchId })
            .send({ batchId, deviceTime: new Date().toISOString(), samples })
            .expect(200)
        ).body.data as { stored: number; dropped: Record<string, number> };
      };
      expect(await batch()).toMatchObject({ stored: 0, dropped: { outsideWorkWindow: 3 } });
      // the employee's way: a correction with the real times (MISSED_CHECK_IN: requestedCheckInAt, requestedCheckOutAt)
      const c = await h.http().post(`${api}/mobile/attendance/corrections`).set(p.s.headers).send({
        date: A.today,
        kind: 'MISSED_CHECK_IN',
        requestedCheckInAt: tIn.toISOString(),
        requestedCheckOutAt: tOut.toISOString(),
        reasonCode: 'FORGOT_CHECK_IN',
      });
      expect([200, 201], JSON.stringify(c.body)).toContain(c.status);
      const row = await h.owner.attendanceCorrection.findUniqueOrThrow({ where: { id: c.body.data.id as string } });
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } });
      const d = await web(
        'post',
        `/approvals/requests/${rq.id}/actions`,
        { action: 'APPROVE', operationId: randomUUID(), version: rq.version },
        mgr,
      );
      expect([200, 201], JSON.stringify(d.body)).toContain(d.status);
      const day = await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: corr.id } });
      expect(day).toMatchObject({ checkInAt: tIn, checkOutAt: tOut, deletedAt: null });
      expect(day.version).toBeGreaterThan(corr.version);
      expect(day.workedMinutes).toBeGreaterThan(0);
      // a check-in is now ALREADY_CHECKED_IN; the same points sent again are stored
      const [again] = await push(p.s, [checkIn(A.today, new Date())]);
      expect(again!.error?.details).toMatchObject({ reason: 'ALREADY_CHECKED_IN', dayId: corr.id });
      const b2 = await batch();
      expect(b2.dropped.outsideWorkWindow).toBe(0);
      expect(b2.stored).toBeGreaterThanOrEqual(1);
    });
  });

  it('#8 a weekly off inside a leave period that the leave does not charge is WEEKLY_OFF when worked, not LEAVE', async () => {
    const ctx = h.app.get(AttendanceContext);
    const prisma = h.app.get(PrismaService);
    // the last weekly off before today (`sun`), the day before it (`sat`)
    let sun = addDays(A.today, -1);
    while (!isOff(sun)) sun = addDays(sun, -1);
    const p = await person();
    const cls0 = await prisma.withTenant(A.tenantId, (tx) => ctx.classify(tx, sun, [p.id]));
    expect(cls0.get(p.id)!.nonWorking?.kind).toBe('WEEKLY_OFF');
    // the day before → the day after, only these two charged (the weekly off is not leave)
    await h.owner.leaveRequest.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId: p.id,
        typeCode: 'CASUAL',
        fromDate: dayToDate(addDays(sun, -1)),
        toDate: dayToDate(addDays(sun, 1)),
        days: 2,
        dayList: [
          { date: addDays(sun, -1), amount: 1 },
          { date: addDays(sun, 1), amount: 1 },
        ],
        status: 'APPROVED',
        reason: 'long weekend',
      },
    });
    const cls = await prisma.withTenant(A.tenantId, async (tx) => ({
      sat: (await ctx.classify(tx, addDays(sun, -1), [p.id])).get(p.id)!.leave,
      sun: (await ctx.classify(tx, sun, [p.id])).get(p.id)!.leave,
    }));
    // before the fix: the weekly off was FULL leave (the request's range)
    expect(cls).toEqual({ sat: { part: 'FULL', typeCode: 'CASUAL' }, sun: null });
    // worked anyway: a late offline check-in of that day
    const [r] = await push(p.s, [checkIn(sun, localTimeIn(sun, '10:00', TZ))]);
    expect(r!.status, JSON.stringify(r)).toBe('ACCEPTED');
    const d = (await live(p.id, sun))[0]!;
    expect(d.statusCodes).toContain('WEEKLY_OFF');
    expect(d.statusCodes).not.toContain('LEAVE');
    expect(d.leaveTypeCode).toBeNull();
  });

  it('#2 register totals over a month of every kind: each day with a status counted once; worked off days apart', async () => {
    const p = await person();
    const from = addDays(A.today, -17);
    // Phase 11 B4b (§2.9): an ABSENT row on a day that is no working day of the person is in no total, so the two
    // ABSENT rows (5 and 6) go on working days of the person's calendar; the rows there take their places
    const ctx = h.app.get(AttendanceContext);
    const off = async (d: string) =>
      !!(await h.app.get(PrismaService).withTenant(A.tenantId, (tx) => ctx.classify(tx, d, [p.id]))).get(p.id)
        ?.nonWorking;
    const pos = [...Array(16).keys()];
    for (const i of [5, 6])
      if (await off(addDays(from, pos[i]!))) {
        let j = 0;
        while (j === 5 || j === 6 || (await off(addDays(from, pos[j]!)))) j++;
        [pos[i], pos[j]] = [pos[j]!, pos[i]!];
      }
    const day = (i: number) => addDays(from, pos[i] ?? i);
    const at = (i: number, hhmm: string) => localTimeIn(day(i), hhmm, TZ);
    const rows: [string[], { in?: boolean; source?: string; status?: boolean }][] = [
      [['PRESENT'], { in: true }], // 0
      [['LATE'], { in: true }], // 1
      [['LATE', 'EARLY_EXIT'], { in: true }], // 2
      [['HALF_DAY'], { in: true }], // 3
      [['ON_DUTY'], { in: true }], // 4
      [['ABSENT', 'LATE'], { in: true }], // 5 closed under the half-day minimum
      [['ABSENT'], { source: 'JOB' }], // 6
      [['LEAVE'], { source: 'LEAVE' }], // 7
      [['WEEKLY_OFF'], { source: 'CALENDAR' }], // 8
      [['HOLIDAY'], { source: 'CALENDAR' }], // 9
      [['PRESENT', 'LEAVE'], { in: true }], // 10 half-day leave worked
      [['PRESENT', 'LEAVE'], { in: true }], // 11 full-day leave worked
      [['PRESENT', 'WEEKLY_OFF'], { in: true }], // 12
      [['ON_DUTY', 'HOLIDAY'], { in: true }], // 13
      [['PRESENT'], { source: 'CORRECTION' }], // 14 marked present by a correction, no times
      [[], { in: true, status: false }], // 15 open, no status yet
    ];
    for (const [i, [codes, o]] of rows.entries())
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: p.id,
          date: dayToDate(day(i)),
          source: o.source ?? 'SYNC',
          checkInAt: o.in ? at(i, '09:30') : null,
          checkOutAt: o.in && o.status !== false ? at(i, '17:30') : null,
          statusCode: codes[0] ?? null,
          statusCodes: codes,
          workedMinutes: o.in && o.status !== false ? 480 : null,
          leaveTypeCode: i === 10 || i === 11 || i === 7 ? 'CASUAL' : null,
        },
      });
    for (const [i, part] of [
      [7, 'FULL'],
      [10, 'HALF'],
      [11, 'FULL'],
    ] as const)
      await approvedRow(p.id, day(i), part);
    const reg = await web('get', `/admin/attendance/register?from=${from}&to=${day(17)}&userId=${p.id}`);
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    const t = reg.body.data[0].totals as Record<string, number>;
    // before the fix: present 6 … leave 3, weeklyOff 2, holiday 2 (worked off days counted twice); no attended
    expect(t).toEqual({
      present: 5,
      absent: 2,
      // Phase 11 B4b (§2.9): the worked day closed ABSENT (5) is absent only, never late (was 3 with it)
      late: 2,
      earlyExit: 1,
      halfDay: 1,
      leave: 1,
      weeklyOff: 1,
      holiday: 1,
      onDuty: 2,
      workedMinutes: 480 * 10,
      attended: 10,
      halfDayLeave: 1,
      workedOnOffDay: 3,
      // Phase 11 (additive): the one unworked leave day is a full-day leave
      leaveDays: 1,
      halfDayLeaveNotWorked: 0,
      // Phase 11 B4b (additive): the two absent days, in days
      absentDays: 2,
    });
    const withStatus = rows.filter(([codes]) => codes.length).length;
    expect(t.attended! + t.absent! + t.leave! + t.weeklyOff! + t.holiday!).toBe(withStatus);
    // P11-B199: the export has the absence in days as its last column, day by day as the totals count it
    const ex = (await web('post', '/admin/attendance/exports', { from, to: day(17) }).expect(200)).body.data;
    const meta = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: ex.fileId } });
    const csv = (await h.app.get(FileStorageAdapter).read(meta.storageKey))!.toString('utf8').split('\n');
    expect(csv[0]!.split(',').slice(-2)).toEqual(['leave_days', 'absent_days']);
    const code = (await h.owner.user.findUniqueOrThrow({ where: { id: p.id } })).employeeCode;
    const absent = new Map(
      csv.filter((l) => l.startsWith(`${code},`)).map((l) => [l.split(',')[3], l.split(',').at(-1)] as const),
    );
    expect([absent.get(day(5)), absent.get(day(6)), absent.get(day(7)), absent.get(day(0))]).toEqual([
      '1',
      '1',
      '',
      '',
    ]);
    expect([...absent.values()].reduce((n, v) => n + Number(v || 0), 0)).toBe(t.absentDays);
  });

  it('Phase 11: a half-day leave without a check-in is half a leave day in the totals and the export', async () => {
    const p = await person();
    const from = addDays(A.today, -6);
    const day = (i: number) => addDays(from, i);
    // 0: full-day leave, 1: half-day leave (approved), 2: half-day leave whose approval is gone (row note only),
    // 3: half-day leave worked (in attended / halfDayLeave, not in leaveDays)
    for (const [i, o] of [
      [0, { note: null, in: false }],
      [1, { note: 'HALF_DAY', in: false }],
      [2, { note: 'HALF_DAY', in: false }],
      [3, { note: null, in: true }],
    ] as const)
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: p.id,
          date: dayToDate(day(i)),
          source: o.in ? 'SYNC' : 'LEAVE',
          checkInAt: o.in ? localTimeIn(day(i), '09:30', TZ) : null,
          checkOutAt: o.in ? localTimeIn(day(i), '13:30', TZ) : null,
          statusCode: o.in ? 'PRESENT' : 'LEAVE',
          statusCodes: o.in ? ['PRESENT', 'LEAVE'] : ['LEAVE'],
          workedMinutes: o.in ? 240 : null,
          leaveTypeCode: 'CASUAL',
          note: o.note,
        },
      });
    await approvedRow(p.id, day(0), 'FULL');
    await approvedRow(p.id, day(1), 'HALF');
    await approvedRow(p.id, day(3), 'HALF');
    const reg = await web('get', `/admin/attendance/register?from=${from}&to=${day(6)}&userId=${p.id}`);
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    const t = reg.body.data[0].totals as Record<string, number>;
    // before the fix: leave 3 and nothing else — each half-day leave counted as a full leave day
    expect(t).toMatchObject({ leave: 3, leaveDays: 2, halfDayLeaveNotWorked: 2, attended: 1, halfDayLeave: 1 });
    // Phase 11 B4b (§2.9): the other half of each unworked half-day leave is absent
    expect(t.absentDays).toBe(1);
    const ex = (await web('post', '/admin/attendance/exports', { from, to: day(6) }).expect(200)).body.data;
    const meta = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: ex.fileId } });
    const csv = (await h.app.get(FileStorageAdapter).read(meta.storageKey))!.toString('utf8').split('\n');
    const head = csv[0]!.split(',');
    // leave_days, then absent_days (P11-B199) at the end
    expect(head.slice(-2)).toEqual(['leave_days', 'absent_days']);
    const code = (await h.owner.user.findUniqueOrThrow({ where: { id: p.id } })).employeeCode;
    const byDate = new Map(
      csv
        .filter((l) => l.startsWith(`${code},`))
        .map((l) => {
          const c = l.split(',');
          return [c[3], `${c[c.length - 2]}|${c[c.length - 1]}`] as const;
        }),
    );
    // leave | absence: the other half of each unworked half-day leave is absent
    expect(Object.fromEntries(byDate)).toEqual({
      [day(0)]: '1|',
      [day(1)]: '0.5|0.5',
      [day(2)]: '0.5|0.5',
      [day(3)]: '|',
    });
  });
  // ───────────── Phase 11 review of B0 (#3 / #6) ─────────────
  /** the next working day (not the weekly off) at least `ahead` days from today */
  const workingDay = (ahead: number) => {
    let d = addDays(A.today, ahead);
    while (isOff(d)) d = addDays(d, 1);
    return d;
  };
  const apply = (p: Person, body: Record<string, unknown>) =>
    h
      .http()
      .post(`${api}/mobile/leave/requests`)
      .set({ ...p.s.headers, 'Idempotency-Key': randomUUID() })
      .send({ typeCode: 'CASUAL', reason: 'B0 review', ...body });
  /** these dates may fall in the next leave year: the person gets a balance there too */
  const nextYear = async (p: Person) => {
    const adj = await web('post', '/admin/leave/balances/adjust', {
      userId: p.id,
      typeCode: 'CASUAL',
      year: Number(A.today.slice(0, 4)) + 1,
      delta: 10,
      reason: 'Opening',
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(200);
  };
  const approve = async (id: string) => {
    const res = await approveCall(id);
    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
  };

  it('P11-B199 review: leave and absence of ABSENT days in the file as in the register; each day in one column at most', async () => {
    const p = await person();
    const ctx = h.app.get(AttendanceContext);
    const off = async (d: string) =>
      !!(await h.app.get(PrismaService).withTenant(A.tenantId, (tx) => ctx.classify(tx, d, [p.id]))).get(p.id)
        ?.nonWorking;
    const days: string[] = [];
    for (let i = 1; days.length < 6; i++) if (!(await off(addDays(A.today, -i)))) days.push(addDays(A.today, -i));
    const rows: [string, string, string[], object, 'HALF' | 'FULL' | null][] = [
      ['absent, half-day leave beside it, no check-in', days[0]!, ['ABSENT'], { source: 'JOB' }, 'HALF'],
      [
        'worked too few hours, closed absent, half-day leave',
        days[1]!,
        ['ABSENT', 'LEAVE'],
        { source: 'SYNC', checkInAt: localTimeIn(days[1]!, '09:30', TZ) },
        'HALF',
      ],
      ['absent, full-day leave approved', days[2]!, ['ABSENT'], { source: 'JOB' }, 'FULL'],
      [
        'half-day leave not worked',
        days[3]!,
        ['LEAVE'],
        { source: 'LEAVE', note: 'HALF_DAY', leaveTypeCode: 'CASUAL' },
        'HALF',
      ],
      ['absent', days[4]!, ['ABSENT'], { source: 'JOB' }, null],
      [
        'half-day leave worked',
        days[5]!,
        ['PRESENT', 'LEAVE'],
        { source: 'SYNC', checkInAt: localTimeIn(days[5]!, '09:30', TZ), workedMinutes: 240 },
        'HALF',
      ],
    ];
    for (const [, d, codes, x, part] of rows) {
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: p.id,
          date: dayToDate(d),
          source: 'SYNC',
          statusCode: codes[0]!,
          statusCodes: codes,
          ...x,
        },
      });
      if (part) await approvedRow(p.id, d, part);
    }
    const from = addDays(A.today, -20);
    const reg = await web('get', `/admin/attendance/register?from=${from}&to=${A.today}&userId=${p.id}`);
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    const t = reg.body.data[0].totals as Record<string, number>;
    const ex = (await web('post', '/admin/attendance/exports', { from, to: A.today }).expect(200)).body.data;
    const meta = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: ex.fileId } });
    const csv = (await h.app.get(FileStorageAdapter).read(meta.storageKey))!.toString('utf8').split('\n');
    const code = (await h.owner.user.findUniqueOrThrow({ where: { id: p.id } })).employeeCode;
    const mine = csv.filter((l) => l.startsWith(`${code},`)).map((l) => l.split(','));
    const cell = (d: string) => {
      const c = mine.find((x) => x[3] === d)!;
      return `${c.at(-2)}|${c.at(-1)}`;
    };
    const sum = (i: number) => mine.reduce((n, c) => n + Number(c.at(i) || 0), 0);
    // the file adds up to the register's totals (before: leave 1.5 in the file, 2.5 in the register)
    expect([sum(-2), sum(-1)]).toEqual([t.leaveDays, t.absentDays]);
    // a full-day leave closed ABSENT: leave only; absent without leave: absence only; a worked day: neither
    expect([cell(days[2]!), cell(days[4]!), cell(days[5]!)]).toEqual(['1|', '|1', '|']);
    // half a day of each: leave and absence beside each other
    for (const d of [days[0]!, days[1]!, days[3]!]) expect(cell(d)).toBe('0.5|0.5');
    // nowhere a 0
    for (const c of mine) expect([c.at(-2), c.at(-1)]).not.toContain('0');
  });

  it('#3 a second half-day leave for the same half of a date is refused (pending or approved); the other half is fine', async () => {
    const p = await person();
    await nextYear(p);
    const d = workingDay(3);
    const d2 = workingDay(5);
    const morning = await leave(p, d, 'HALF');
    // the same morning again (phone, online): refused with the half and the date
    const again = await apply(p, { fromDate: d, toDate: d, toHalf: 'FIRST' });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body.error.details).toEqual({
      reason: 'OVERLAPPING_LEAVE',
      requestId: morning.id,
      date: d,
      part: 'MORNING',
    });
    // the same morning queued offline: the sync answer refuses it the same way
    const op = syncOp({
      entity: 'leave_request',
      op: 'CREATE',
      payload: { typeCode: 'CASUAL', fromDate: d, toDate: d, toHalf: 'FIRST', reason: 'offline' },
      clientTime: new Date().toISOString(),
    });
    const [off] = await push(p.s, [op]);
    expect(off).toMatchObject({
      status: 'REJECTED',
      error: { code: 'CONFLICT', details: { reason: 'OVERLAPPING_LEAVE', part: 'MORNING', date: d } },
    });
    // the quote before applying still answers (it names the overlapping request)
    const quote = await h
      .http()
      .get(`${api}/mobile/leave/preview?typeCode=CASUAL&fromDate=${d}&toDate=${d}&toHalf=FIRST`)
      .set(p.s.headers);
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    expect(quote.body.data.overlapping).toBe(morning.id);
    // the afternoon of the same date is another half: accepted
    const afternoon = await apply(p, { fromDate: d, toDate: d, fromHalf: 'SECOND' });
    expect(afternoon.status, JSON.stringify(afternoon.body)).toBe(200);
    expect(afternoon.body.data).toMatchObject({ status: 'PENDING', days: 0.5 });
    // now the whole day is taken: a full day or a leave starting that afternoon is refused
    // (the first request that clashes is named, with the half it shares)
    expect((await apply(p, { fromDate: d, toDate: d })).body.error.details).toMatchObject({
      reason: 'OVERLAPPING_LEAVE',
      requestId: morning.id,
      part: 'MORNING',
    });
    expect((await apply(p, { fromDate: d, toDate: d2, fromHalf: 'SECOND' })).body.error.details).toMatchObject({
      reason: 'OVERLAPPING_LEAVE',
      requestId: afternoon.body.data.id,
      part: 'AFTERNOON',
    });
    // approved: the same answer
    await approve(morning.id);
    expect((await apply(p, { fromDate: d, toDate: d, toHalf: 'FIRST' })).body.error.details).toMatchObject({
      reason: 'OVERLAPPING_LEAVE',
      requestId: morning.id,
    });
    // a cancelled half frees it again
    await cancel(morning.id);
    const back = await apply(p, { fromDate: d, toDate: d, toHalf: 'FIRST' });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
  });

  it('#3 existing double half-day rows stay as they are; a new request on that date is refused, another date is not', async () => {
    const p = await person();
    await nextYear(p);
    const d = workingDay(9);
    const a = await approvedRow(p.id, d, 'HALF');
    const b = await approvedRow(p.id, d, 'HALF');
    const res = await apply(p, { fromDate: d, toDate: d, toHalf: 'FIRST' });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: 'OVERLAPPING_LEAVE', part: 'MORNING' });
    expect([a.id, b.id]).toContain(res.body.error.details.requestId); // both cover the morning
    expect((await h.owner.leaveRequest.findMany({ where: { id: { in: [a.id, b.id] } } })).map((r) => r.status)).toEqual(
      ['APPROVED', 'APPROVED'],
    );
    // the afternoon of that date is still free
    expect((await apply(p, { fromDate: d, toDate: d, fromHalf: 'SECOND' })).status).toBe(200);
  });

  it('#6 totals: a half-day leave on a holiday or a weekly off is that day, not leave; morning + afternoon is one leave day', async () => {
    const p = await person();
    await nextYear(p);
    // the last weekly off before today and the day before it as a holiday row
    let sun = addDays(A.today, -1);
    while (!isOff(sun)) sun = addDays(sun, -1);
    const hol = addDays(sun, -1);
    for (const [day, code] of [
      [hol, 'HOLIDAY'],
      [sun, 'WEEKLY_OFF'],
    ] as const) {
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: p.id,
          date: dayToDate(day),
          source: 'CALENDAR',
          statusCode: code,
          statusCodes: [code],
        },
      });
      // a half-day leave approved before the day became a holiday / off day
      await approvedRow(p.id, day, 'HALF');
    }
    // morning and afternoon of one working day, each applied and approved on the phone
    const d = workingDay(12);
    const m = await leave(p, d, 'HALF');
    const a = await apply(p, { fromDate: d, toDate: d, fromHalf: 'SECOND' });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    await approve(m.id);
    await approve(a.body.data.id as string);
    const rows = await live(p.id, d);
    expect(rows.map((r) => [r.statusCode, r.leaveTypeCode])).toEqual([['LEAVE', 'CASUAL']]);
    const reg = await web('get', `/admin/attendance/register?from=${hol}&to=${d}&userId=${p.id}`);
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    const t = reg.body.data[0].totals as Record<string, number>;
    expect(t).toMatchObject({
      holiday: 1,
      weeklyOff: 1,
      leave: 1,
      leaveDays: 1,
      halfDayLeaveNotWorked: 0,
      attended: 0,
      halfDayLeave: 0,
    });
  });

  it('Phase 11 B4b (§2.9): closed ABSENT is absent only, ABSENT on a day off is in no total, half-day leave is half absent; leavePart', async () => {
    const p = await person();
    // four working days and the last weekly off before today
    let sun = addDays(A.today, -1);
    while (!isOff(sun)) sun = addDays(sun, -1);
    const ctx = h.app.get(AttendanceContext);
    const work: string[] = [];
    for (let d = addDays(sun, -1); work.length < 3; d = addDays(d, -1))
      if (
        !(await h.app.get(PrismaService).withTenant(A.tenantId, (tx) => ctx.classify(tx, d, [p.id]))).get(p.id)
          ?.nonWorking
      )
        work.push(d);
    const [lateAbsent, halfAbsent, halfNotWorked] = work as [string, string, string];
    const row = (day: string, codes: string[], checkIn: boolean, note: string | null = null) =>
      h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: p.id,
          date: dayToDate(day),
          source: checkIn ? 'SYNC' : codes[0] === 'LEAVE' ? 'LEAVE' : 'JOB',
          checkInAt: checkIn ? localTimeIn(day, '11:30', TZ) : null,
          checkOutAt: checkIn ? localTimeIn(day, '12:30', TZ) : null,
          statusCode: codes[0]!,
          statusCodes: codes,
          workedMinutes: checkIn ? 60 : null,
          leaveTypeCode: codes.includes('LEAVE') ? 'CASUAL' : null,
          note,
        },
      });
    // late, then closed ABSENT (too few hours): absent only — never late
    await row(lateAbsent, ['ABSENT', 'LATE'], true);
    // checked in on a day with an approved half-day leave, closed ABSENT: 0.5 absent and 0.5 leave
    await row(halfAbsent, ['ABSENT', 'LEAVE'], true);
    await approvedRow(p.id, halfAbsent, 'HALF');
    // a half-day leave without a check-in: 0.5 leave and 0.5 absent
    await row(halfNotWorked, ['LEAVE'], false, 'HALF_DAY');
    await approvedRow(p.id, halfNotWorked, 'HALF');
    // an ABSENT row on the weekly off: in no total
    await row(sun, ['ABSENT'], false);
    const from = addDays(sun, -14);
    const reg = await web('get', `/admin/attendance/register?from=${from}&to=${sun}&userId=${p.id}`);
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    const r = reg.body.data[0] as {
      totals: Record<string, number>;
      days: { date: string; leavePart?: string | null }[];
    };
    expect(r.totals).toMatchObject({
      absent: 2,
      absentDays: 2, // 1 + 0.5 + 0.5
      leave: 1,
      leaveDays: 1, // 0.5 + 0.5
      halfDayLeaveNotWorked: 1,
      late: 0,
      attended: 0,
      weeklyOff: 0,
      halfDayLeave: 1, // the worked half-day leave closed ABSENT, in `absent`
    });
    const part = Object.fromEntries(r.days.map((d) => [d.date, d.leavePart]));
    expect(part).toEqual({ [lateAbsent]: null, [halfAbsent]: 'MORNING', [halfNotWorked]: 'MORNING', [sun]: null });
  });
});
