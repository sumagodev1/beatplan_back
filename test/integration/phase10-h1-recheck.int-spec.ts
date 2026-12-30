import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addDays, dayToDate, localTimeIn, startOfDayIn, todayIn } from '../../src/common/dates.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { AttendanceContext } from '../../src/attendance/attendance-context.js';
import { DayCloseService } from '../../src/attendance/day-close.service.js';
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

/**
 * Re-check of the H1 fix (PHASE10_CODE_REVIEW3.md "H1 fix, re-check", S1–S6): a leave decision never turns the
 * employee's own offline action into a conflict (S1); day close never wipes or fails on a check-in of the same moment
 * (S2); a correction and a leave decision / check-in of the same day never write over each other (S3, S5); task due
 * days and day close bounds in the organization's day (S4); the remaining half-day leave's type (S6).
 */
const api = '/api/v1';
const TZ = 'Asia/Kolkata';
type Res = {
  status: string;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
const near = { checkInLat: 19.9976, checkInLng: 73.7899 };

describeDb('Phase 10 — H1 re-check S1–S6', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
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
    const mobile = `98763${String(10_000 + ++n).slice(-5)}`;
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        employeeCode: `HS-${n}-${randomUUID().slice(0, 4)}`,
        name: `H1 Recheck ${n}`,
        mobile,
        status: 'ACTIVE',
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

  beforeAll(async () => {
    // check-ins, breaks and corrections of this file lie hours or minutes before now, all in one organization day: it is
    // noon whenever the file runs. What happens at midnight (S4) names its own times
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(localTimeIn(todayIn(TZ), '12:00', TZ));
    h = await createHarness();
    A = await seedTestTenant(h, 'H1S');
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
            startFieldWorkStep: true,
          },
          gps: { ...(pd.gps ?? {}), trackingDays: 'ALL_DAYS', trackingStart: '00:00', trackingEnd: '23:59' },
        },
        configVersion: { increment: 1 },
      },
    });
  });
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });
  const act = (dayId: string, action: string, baseVersion: number, at = new Date()) =>
    syncOp({
      entity: 'attendance',
      entityId: dayId,
      op: 'ACTION',
      action,
      baseVersion,
      payload: { ...near },
      clientTime: at.toISOString(),
    });
  /** The employee asks for a correction; the manager approves it (approvals inbox). */
  const correction = async (p: Person, body: Record<string, unknown>) => {
    const c = await h
      .http()
      .post(`${api}/mobile/attendance/corrections`)
      .set({ ...p.s.headers, 'Idempotency-Key': randomUUID() })
      .send({ date: A.today, reasonCode: 'FORGOT_CHECK_IN', ...body });
    expect([200, 201], JSON.stringify(c.body)).toContain(c.status);
    return c.body.data.id as string;
  };
  const approveCorrectionCall = async (id: string) => {
    const row = await h.owner.attendanceCorrection.findUniqueOrThrow({ where: { id } });
    const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } });
    return web(
      'post',
      `/approvals/requests/${rq.id}/actions`,
      { action: 'APPROVE', operationId: randomUUID(), version: rq.version },
      mgr,
    );
  };
  const ok = (res: { status: number; body: unknown }) =>
    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
  /** a time of today's organization day, at least 30 min after its start, `back` ms before now (whole minute) */
  const todayAt = (back: number) =>
    new Date(
      Math.floor(Math.max(startOfDayIn(A.today, TZ).getTime() + 30 * 60_000, Date.now() - back) / 60_000) * 60_000,
    );
  const checkedIn = async (p: Person, at = todayAt(2 * 3_600_000)) => {
    const [r] = await push(p.s, [checkIn(A.today, at)]);
    expect(r!.status, JSON.stringify(r)).toBe('ACCEPTED');
    return (await live(p.id, A.today))[0]!;
  };
  const REPEAT = 20;
  /**
   * Runs `during` (another request of the same person) once the server classifies that person's `day` inside the
   * write under test, i.e. after it read the day: before the fixes the other request committed in between; with the day
   * lock it waits (bounded here) until the write under test commits.
   */
  const whileClassifying = <T>(userId: string, day: string, during: () => Promise<T>) => {
    const ctx = h.app.get(AttendanceContext);
    const orig = ctx.classify.bind(ctx);
    const box: { started?: Promise<T> } = {};
    const spy = vi.spyOn(ctx, 'classify').mockImplementation(async (tx, d, ids, ...rest) => {
      if (!box.started && d === day && ids.includes(userId)) {
        box.started = during();
        await Promise.race([box.started, new Promise((r) => setTimeout(r, 1500))]);
      }
      return orig(tx, d, ids, ...rest);
    });
    return {
      result: async () => {
        spy.mockRestore();
        expect(box.started, 'the hook ran').toBeDefined();
        return box.started!;
      },
      restore: () => spy.mockRestore(),
    };
  };

  describe('S1 a leave decision on a worked day: the employee’s own action with the old base version stays accepted', () => {
    it.each([
      ['check-out', (id: string, v: number) => checkOut(id, v, new Date())],
      ['break start', (id: string, v: number) => act(id, 'break_start', v)],
      ['start field work', (id: string, v: number) => act(id, 'start_field_work', v)],
    ] as const)('%s', async (_name, op) => {
      for (const part of ['HALF', 'FULL'] as const) {
        const p = await person();
        const day = await checkedIn(p);
        await decide((await leave(p, A.today, part)).id);
        const after = (await live(p.id, A.today))[0]!;
        expect(after.version).toBeGreaterThan(day.version);
        expect(after.updatedBy).toBe(day.updatedBy);
        // before the fix: updatedBy = the manager → REJECTED CONFLICT for the phone's queued action
        const [r] = await push(p.s, [op(day.id, day.version)]);
        expect(r!.status, `${part} ${JSON.stringify(r)}`).toBe('ACCEPTED');
        const end = (await live(p.id, A.today))[0]!;
        expect(end).toMatchObject({ id: day.id, leaveTypeCode: 'CASUAL' });
        expect(end.statusCodes).toContain('LEAVE');
      }
    });

    it('then break end and check-out, each with the base version the phone had before the decision', async () => {
      const p = await person();
      const day = await checkedIn(p);
      await decide((await leave(p, A.today, 'HALF')).id);
      for (const o of [
        act(day.id, 'break_start', day.version, new Date(Date.now() - 180_000)),
        act(day.id, 'break_end', day.version + 1, new Date(Date.now() - 120_000)),
        checkOut(day.id, day.version + 2, new Date(Date.now() - 60_000)),
      ]) {
        const [r] = await push(p.s, [o]);
        expect(r!.status, JSON.stringify(r)).toBe('ACCEPTED');
      }
      expect((await live(p.id, A.today))[0]!.checkOutAt).not.toBeNull();
    });
  });

  describe('S5 a leave decision and a check-out of the same day at the same moment', () => {
    it('the check-out lands while the approval is between its read and its write: both succeed', async () => {
      const p = await person();
      const day = await checkedIn(p);
      const lr = await leave(p, A.today, 'HALF');
      const hook = whileClassifying(p.id, A.today, () => push(p.s, [checkOut(day.id, day.version, new Date())]));
      let res;
      try {
        res = await approveCall(lr.id);
      } finally {
        hook.restore();
      }
      // before the fix: 409 (the approval's guarded write missed the version the check-out had just raised)
      ok(res);
      const [out] = await hook.result();
      expect(out!.status, JSON.stringify(out)).toBe('ACCEPTED');
      const end = (await live(p.id, A.today))[0]!;
      expect(end.checkOutAt).not.toBeNull();
      expect(end).toMatchObject({ id: day.id, leaveTypeCode: 'CASUAL' });
      expect(end.statusCodes).toContain('LEAVE');
    });

    it(`both succeed, the day has both (${REPEAT} rounds)`, async () => {
      for (let i = 0; i < REPEAT; i++) {
        const p = await person();
        const day = await checkedIn(p);
        const lr = await leave(p, A.today, 'HALF');
        const [res, out] = await Promise.all([
          approveCall(lr.id),
          push(p.s, [checkOut(day.id, day.version, new Date())]),
        ]);
        ok(res);
        expect(out[0]!.status, `round ${i} ${JSON.stringify(out[0])}`).toBe('ACCEPTED');
        const end = (await live(p.id, A.today))[0]!;
        expect(end.checkOutAt).not.toBeNull();
        expect(end).toMatchObject({ id: day.id, leaveTypeCode: 'CASUAL' });
      }
    });
  });

  describe('S3 / S5 a correction and a leave decision of the same worked day approved at the same moment', () => {
    it.each(['correction first', 'leave first'] as const)(`%s: both land (${REPEAT} rounds)`, async (order) => {
      for (let i = 0; i < REPEAT; i++) {
        const p = await person();
        const day = await checkedIn(p);
        const wanted = new Date(day.checkInAt!.getTime() - 15 * 60_000);
        const cid = await correction(p, { kind: 'WRONG_TIME', requestedCheckInAt: wanted.toISOString() });
        const lr = await leave(p, A.today, 'HALF');
        const calls =
          order === 'correction first'
            ? [approveCorrectionCall(cid), approveCall(lr.id)]
            : [approveCall(lr.id), approveCorrectionCall(cid)];
        for (const r of await Promise.all(calls)) ok(r);
        const rows = await live(p.id, A.today);
        expect(rows.map((r) => r.id)).toEqual([day.id]);
        expect(rows[0]!.checkInAt).toEqual(wanted);
        expect(rows[0]!.flags).toContain('CORRECTED');
        expect(rows[0]).toMatchObject({ leaveTypeCode: 'CASUAL' });
        expect(rows[0]!.statusCodes).toContain('LEAVE');
        expect((await h.owner.attendanceCorrection.findUniqueOrThrow({ where: { id: cid } })).dayId).toBe(day.id);
      }
    });

    it(`a correction approved while a check-in replaces the day's placeholder: the correction is on the live row (${REPEAT} rounds)`, async () => {
      for (let i = 0; i < REPEAT; i++) {
        const p = await person();
        const ph = await h.owner.attendanceDay.create({
          data: {
            id: randomUUID(),
            tenantId: A.tenantId,
            userId: p.id,
            date: dayToDate(A.today),
            source: 'JOB',
            statusCode: 'ABSENT',
            statusCodes: ['ABSENT'],
            workedMinutes: 0,
            version: 2,
          },
        });
        const wanted = todayAt(3 * 3_600_000);
        const cid = await correction(p, { kind: 'MISSED_CHECK_IN', requestedCheckInAt: wanted.toISOString() });
        const [res, out] = await Promise.all([approveCorrectionCall(cid), push(p.s, [checkIn(A.today, new Date())])]);
        ok(res);
        const rows = await live(p.id, A.today);
        expect(rows).toHaveLength(1);
        const c = await h.owner.attendanceCorrection.findUniqueOrThrow({ where: { id: cid } });
        // before the fix: the correction could be written on the placeholder the check-in had just removed
        expect(c.dayId, `round ${i} ${JSON.stringify(out[0])}`).toBe(rows[0]!.id);
        expect(rows[0]!.checkInAt).toEqual(wanted);
        expect(rows[0]!.flags).toContain('CORRECTED');
        if (out[0]!.status === 'ACCEPTED') expect(rows[0]!.id).not.toBe(ph.id);
        else expect(out[0]!.error?.details).toMatchObject({ reason: 'ALREADY_CHECKED_IN', dayId: ph.id });
      }
    });
  });

  describe('S2 day close and a check-in of the same moment', () => {
    /** today's day close (after the auto check-out time); `during` runs once the chunk has chosen its people */
    const closeWith = async (who: string, during: () => Promise<Res[]>) => {
      const svc = h.app.get(DayCloseService);
      const prisma = h.app.get(PrismaService);
      // today's chunk only (the person exists since today); the check-in starts after the chunk chose its people
      const hook = whileClassifying(who, A.today, during);
      let n: number;
      try {
        n = await prisma.withTenant(A.tenantId, (tx) => svc.dayClose(tx, A.tenantId, A.today, '23:59', new Date()), {
          timeoutMs: 60_000,
        });
      } finally {
        hook.restore();
      }
      return { n, during: await hook.result() };
    };
    const removedRow = (userId: string) =>
      h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId,
          date: dayToDate(A.today),
          source: 'LEAVE',
          statusCode: 'LEAVE',
          statusCodes: ['LEAVE'],
          leaveTypeCode: 'CASUAL',
          deletedAt: new Date(),
          version: 3,
        },
      });

    it('a check-in on the id of a removed row of the day is never wiped by the day close', async () => {
      const p = await person();
      const gone = await removedRow(p.id);
      const r = await closeWith(p.id, () => push(p.s, [checkIn(A.today, new Date(), gone.id)]));
      const res = r.during[0]!;
      expect(res.status, JSON.stringify(res)).toBe('ACCEPTED');
      const rows = await live(p.id, A.today);
      expect(rows.map((x) => x.id)).toEqual([gone.id]);
      // before the fix: the day close wrote the removed row back over the accepted check-in (checkInAt null, ABSENT)
      expect(rows[0]!.checkInAt).not.toBeNull();
      expect(await h.owner.attendanceEvent.count({ where: { dayId: gone.id, kind: 'CHECK_IN' } })).toBe(1);
    });

    it('a check-in with a new id while the day close revives the removed row: no failure, other people closed', async () => {
      const p = await person();
      const other = await person();
      const gone = await removedRow(p.id);
      // before the fix: the revive hit the live-row unique index and the whole chunk rolled back
      const r = await closeWith(p.id, () => push(p.s, [checkIn(A.today, new Date())]));
      expect(r.n).toBeGreaterThanOrEqual(1);
      expect(r.during[0]!.status).toBe('ACCEPTED');
      const rows = await live(p.id, A.today);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.checkInAt).not.toBeNull();
      expect(rows[0]!.id).not.toBe(gone.id);
      expect(await live(other.id, A.today)).toHaveLength(1);
    });
  });

  describe('S4 the organization day at 00:30 IST', () => {
    it('day close: a person created at 00:30 IST today gets no row for yesterday', async () => {
      const p = await person();
      await h.owner.user.update({ where: { id: p.id }, data: { createdAt: localTimeIn(A.today, '00:30', TZ) } });
      const svc = h.app.get(DayCloseService);
      const prisma = h.app.get(PrismaService);
      await prisma.withTenant(A.tenantId, (tx) => svc.dayClose(tx, A.tenantId, A.today, '23:59', new Date()), {
        timeoutMs: 60_000,
      });
      // before the fix: created_at < the UTC midnight of today → closed ABSENT for yesterday too
      expect(await live(p.id, addDays(A.today, -1))).toHaveLength(0);
      expect(await live(p.id, A.today)).toHaveLength(1);
    });

    it('tasks dueFrom / dueTo are organization days: 00:30 and 23:30 IST of the day in, 00:30 IST of the next day out', async () => {
      const day = addDays(A.today, 3);
      const tag = `S4-${randomUUID().slice(0, 6)}`;
      const at = {
        early: localTimeIn(day, '00:30', TZ),
        late: localTimeIn(day, '23:30', TZ),
        next: localTimeIn(addDays(day, 1), '00:30', TZ),
      };
      for (const [k, dueAt] of Object.entries(at)) {
        const res = await web(
          'post',
          '/admin/tasks',
          {
            title: `${tag} ${k}`,
            categoryCode: 'SURVEY',
            dueAt: dueAt.toISOString(),
            assignees: { userIds: [A.userId] },
          },
          mgr,
        );
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      }
      const list = await web('get', `/admin/tasks?dueFrom=${day}&dueTo=${day}&q=${tag}&pageSize=50`, undefined, mgr);
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      // before the fix: UTC days → 00:30 IST missing, 00:30 IST of the next day included
      expect((list.body.data as { title: string }[]).map((t) => t.title).sort()).toEqual([
        `${tag} early`,
        `${tag} late`,
      ]);
    });
  });

  it('S6 two half-day leaves of different types, one cancelled: the row carries the remaining type, version raised', async () => {
    const p = await person();
    const day = addDays(A.today, 2);
    const adj = await web('post', '/admin/leave/balances/adjust', {
      userId: p.id,
      typeCode: 'SICK',
      year: Number(day.slice(0, 4)),
      delta: 5,
      reason: 'Opening',
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(200);
    const apply = async (typeCode: string, half: object) => {
      const res = await h
        .http()
        .post(`${api}/mobile/leave/requests`)
        .set({ ...p.s.headers, 'Idempotency-Key': randomUUID() })
        .send({ typeCode, fromDate: day, toDate: day, reason: 'S6', ...half });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data.id as string;
    };
    const morning = await apply('CASUAL', { toHalf: 'FIRST' });
    await decide(morning);
    const afternoon = await apply('SICK', { fromHalf: 'SECOND' });
    await decide(afternoon);
    const before = (await live(p.id, day))[0]!;
    expect(before.leaveTypeCode).toBe('CASUAL');
    await cancel(morning);
    const after = await live(p.id, day);
    expect(after).toHaveLength(1);
    // before the fix: still CASUAL (the cancelled request's type)
    expect(after[0]).toMatchObject({ id: before.id, leaveTypeCode: 'SICK', note: 'HALF_DAY' });
    expect(after[0]!.version).toBeGreaterThan(before.version);
  });
});
