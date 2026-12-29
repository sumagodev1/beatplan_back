import { randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
import { FieldMaintenanceJob, LeaveAccrualJob } from '../../src/jobs/field-jobs.js';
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
import { leaveYearOf } from '../../src/leave/leave-rules.js';
import { settled } from '../support/settled.js';

const api = '/api/v1';
const isSunday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;
const nextWorking = (d: string) => {
  let x = addDays(d, 1);
  while (isSunday(x)) x = addDays(x, 1);
  return x;
};
const monday = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));
type Res = { status: string; serverRecord?: Record<string, unknown>; error?: { code: string } };

describeDb('Phase 9 module 4 — leave, balances, accrual, absence triggers (§4 / §11.4)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let mgrId = '';
  let d1 = '';
  let d2 = '';
  let year = 0;
  let yearStartMonth = 1;

  const send = (path: string, body: object, s: WebSession | Session) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[]) =>
    (await send('/mobile/sync/push', { operations: ops }, field).expect(200)).body.data.results as Res[];
  type Bal = { typeCode: string; available: number; used: number; pending: number; opening: number; accrued: number };
  const balance = async (typeCode = 'CASUAL'): Promise<Bal> =>
    ((await get('/mobile/leave', field).expect(200)).body.data.balances as Bal[]).find((b) => b.typeCode === typeCode)!;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9L');
    B = await seedTestTenant(h, 'P9M');
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    // plans approve on submit; the leave rule stays active
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: { startsWith: 'plan_' } },
      data: { status: 'INACTIVE' },
    });
    // the days of the test stay in one leave year; the turn of the year has its own tests (phase11-leave-year)
    if (['12', '01'].includes(A.today.slice(5, 7))) yearStartMonth = 7;
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: {
          ...(t.policyDefaults as object),
          beat: { approvalRequired: false },
          planning: { maxVisitsPerDay: 5 },
          leave: { yearStartMonth },
        },
      },
    });
    d1 = nextWorking(addDays(A.today, 1));
    d2 = nextWorking(d1);
    year = leaveYearOf(A.today, yearStartMonth);
    // weekly plans of the field user: visits today, on d1 and on d2 (grouped by week)
    const items: [number, string][] = [
      [0, A.today],
      [1, d1],
      [2, d2],
    ].filter(([, d]) => !isSunday(d as string)) as [number, string][];
    const weeks = new Map<string, [number, string][]>();
    for (const it of items) weeks.set(monday(it[1]), [...(weeks.get(monday(it[1])) ?? []), it]);
    for (const list of weeks.values()) {
      const p = (
        await send(
          '/admin/plans',
          {
            kind: 'WEEK',
            date: list[0]![1],
            ownerUserId: A.userId,
            items: list.map(([i, date]) => ({ itemType: 'VISIT', customerId: A.customerIds[i], date })),
          },
          mgr,
        ).expect(200)
      ).body.data as { id: string; version: number };
      await send(`/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, mgr).expect(200);
    }
  });
  afterAll(async () => h?.close());

  it('balances: phone summary, adjust (scope, self, permission), ledger', async () => {
    const m = (await get('/mobile/leave', field).expect(200)).body.data;
    expect(m.types.map((t: { code: string }) => t.code)).toEqual(['CASUAL', 'SICK', 'EARNED', 'UNPAID']);
    expect(m.types.find((t: { code: string }) => t.code === 'EARNED')).toMatchObject({ halfDayAllowed: false });
    expect(m.policy).toMatchObject({ allowNegative: false, backdateDays: 7, yearStartMonth });
    expect(m.balances.find((b: { typeCode: string }) => b.typeCode === 'CASUAL')).toMatchObject({ available: 0 });
    const adj = (
      await send(
        '/admin/leave/balances/adjust',
        { userId: A.userId, typeCode: 'CASUAL', year, delta: 3, reason: 'Opening' },
        admin,
      ).expect(200)
    ).body.data;
    expect(adj).toMatchObject({ adjusted: 3, available: 3 });
    await send(
      '/admin/leave/balances/adjust',
      { userId: A.userId, typeCode: 'SICK', year, delta: 1, reason: 'x' },
      mgr,
    ).expect(403);
    const adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } })).id;
    expect(
      (
        await send(
          '/admin/leave/balances/adjust',
          { userId: adminId, typeCode: 'CASUAL', year, delta: 1, reason: 'x' },
          admin,
        ).expect(403)
      ).body.error.details.reason,
    ).toBe('SELF_APPROVAL_FORBIDDEN');
    await send(
      '/admin/leave/balances/adjust',
      { userId: A.userId, typeCode: 'CASUAL', year, delta: 1, reason: 'x' },
      adminB,
    ).expect(404);
    const ledger = (await get(`/admin/leave/ledger?userId=${A.userId}`, admin).expect(200)).body.data;
    expect(ledger[0]).toMatchObject({ kind: 'ADJUST', amount: 3, reason: 'Opening' });
    const bl = (await get(`/admin/leave/balances?userId=${A.userId}`, mgr).expect(200)).body;
    expect(bl.data.find((b: { typeCode: string }) => b.typeCode === 'CASUAL').available).toBe(3);
    expect(await h.owner.auditLog.count({ where: { tenantId: A.tenantId, action: 'leave.balance_adjusted' } })).toBe(1);
  });

  it('validation: working days, halves, document, window, balance', async () => {
    const pv = (await get(`/mobile/leave/preview?typeCode=CASUAL&fromDate=${d1}&toDate=${d2}`, field).expect(200)).body
      .data;
    expect(pv).toMatchObject({ days: 2, available: 3, afterApproval: 1, plannedVisits: 2 });
    // web ask: GET /admin/leave/preview — same quote on the WEB channel, guarded by leave.request.create (the seeded
    // web roles leave it out, so the org admin is refused on the permission, not the channel); phone token refused
    const wq = await get(`/admin/leave/preview?typeCode=CASUAL&fromDate=${d1}&toDate=${d2}`, admin).expect(403);
    expect(wq.body.error.details).toMatchObject({ permission: 'leave.request.create' });
    await get(`/admin/leave/preview?typeCode=CASUAL&fromDate=${d1}&toDate=${d2}`, field).expect(403);
    const apply = (body: object) => send('/mobile/leave/requests', body, field);
    type Err = {
      code: string;
      details: { code: string; params?: object }[] & { available: number; requested: number };
    };
    const code = async (body: object, status: number): Promise<Err> =>
      (await apply(body).expect(status)).body.error as Err;
    const sunday = (() => {
      let x = A.today;
      while (!isSunday(x)) x = addDays(x, 1);
      return x;
    })();
    expect(
      (await code({ typeCode: 'CASUAL', fromDate: sunday, toDate: sunday, reason: 'r' }, 400)).details[0]!.code,
    ).toBe('NO_WORKING_DAYS');
    expect(
      (await code({ typeCode: 'EARNED', fromDate: d1, toDate: d1, toHalf: 'FIRST', reason: 'r' }, 400)).details[0]!
        .code,
    ).toBe('HALF_DAY_NOT_ALLOWED');
    expect((await code({ typeCode: 'CASUAL', fromDate: d2, toDate: d1, reason: 'r' }, 400)).details[0]!.code).toBe(
      'BEFORE_START',
    );
    expect(
      (
        await code(
          { typeCode: 'CASUAL', fromDate: addDays(A.today, -20), toDate: addDays(A.today, -20), reason: 'r' },
          400,
        )
      ).details[0]!,
    ).toMatchObject({ code: 'OUTSIDE_WINDOW', params: { backdateDays: 7 } });
    const far = nextWorking(nextWorking(nextWorking(addDays(d2, 7))));
    expect(
      (await code({ typeCode: 'SICK', fromDate: addDays(d2, 7), toDate: far, reason: 'r' }, 400)).details[0]!.code,
    ).toBe('DOCUMENT_REQUIRED');
    const ins = await code({ typeCode: 'CASUAL', fromDate: addDays(d2, 7), toDate: addDays(d2, 13), reason: 'r' }, 409);
    expect(ins.code).toBe('INSUFFICIENT_BALANCE');
    // the balance of the leave year of those days (may be next year's, still empty)
    expect(ins.details.requested).toBeGreaterThan(ins.details.available);
    expect(await h.owner.leaveRequest.count({ where: { tenantId: A.tenantId } })).toBe(0);
  });

  it('engine: apply (held) → manager approves → USE, LEAVE days, replanning; pull; cancel restores everything', async () => {
    const r = (
      await send(
        '/mobile/leave/requests',
        { typeCode: 'CASUAL', fromDate: d1, toDate: d2, reason: 'Wedding' },
        field,
      ).expect(200)
    ).body.data;
    expect(r).toMatchObject({
      status: 'PENDING',
      days: 2,
      statusLabels: { en: 'Pending' },
      impact: { plannedVisits: 2 },
    });
    expect(r.approvalRequestId).toBeTruthy();
    expect(await balance()).toMatchObject({ pending: 2, available: 1 });
    expect(
      (
        await send(
          '/mobile/leave/requests',
          { typeCode: 'CASUAL', fromDate: d2, toDate: d2, reason: 'x' },
          field,
        ).expect(409)
      ).body.error.details,
    ).toMatchObject({ reason: 'OVERLAPPING_LEAVE', requestId: r.id });
    // web manual decision refused while the engine routes it
    expect(
      (await send(`/admin/leave/requests/${r.id}/decision`, { decision: 'APPROVE', version: 1 }, mgr).expect(409)).body
        .error.details.reason,
    ).toBe('APPROVAL_PENDING');
    // UI M15: the row says what I may do and where (pending engine request → APPROVE / REJECT via INBOX)
    const pend = (await get(`/admin/leave/requests?userId=${A.userId}`, mgr).expect(200)).body.data as {
      id: string;
      actions: { action: string; via: string; reasonRequired: boolean }[];
    }[];
    expect(pend.find((x) => x.id === r.id)!.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'APPROVE', via: 'INBOX' }),
        expect.objectContaining({ action: 'REJECT', via: 'INBOX' }),
      ]),
    );
    const viewer = (await get(`/admin/leave/requests?userId=${A.userId}`, admin).expect(200)).body.data as {
      id: string;
      actions: unknown[];
    }[];
    expect(Array.isArray(viewer.find((x) => x.id === r.id)!.actions)).toBe(true);
    const inbox = (await get('/approvals/inbox', mgr).expect(200)).body.data as {
      id: string;
      entityKey: string;
      version: number;
    }[];
    const item = inbox.find((i) => i.id === r.approvalRequestId)!;
    expect(item.entityKey).toBe('leave_request');
    await send(
      `/approvals/requests/${item.id}/actions`,
      { action: 'APPROVE', version: item.version, operationId: randomUUID() },
      mgr,
    ).expect(201);
    const lr = await h.owner.leaveRequest.findUniqueOrThrow({ where: { id: r.id } });
    expect(lr.status).toBe('APPROVED');
    expect(await balance()).toMatchObject({ pending: 0, used: 2, available: 1 });
    const days = await h.owner.attendanceDay.findMany({
      where: { userId: A.userId, source: 'LEAVE', deletedAt: null },
    });
    expect(days.map((d) => d.leaveTypeCode)).toEqual(['CASUAL', 'CASUAL']);
    const ev = await h.owner.replanningEvent.findFirstOrThrow({ where: { leaveRequestId: r.id } });
    expect(ev).toMatchObject({ trigger: 'LEAVE', status: 'OPEN', affectedCount: 2, ownerUserId: mgrId });
    expect(
      await h.owner.exceptionEvent.count({ where: { replanningEventId: ev.id, kind: 'ABSENCE', status: 'OPEN' } }),
    ).toBe(2);
    const row = (await get(`/admin/leave/requests?userId=${A.userId}`, mgr).expect(200)).body.data[0];
    expect(row).toMatchObject({ status: 'APPROVED', impact: { plannedVisits: 2, replanningEventId: ev.id } });
    expect(row.actions).toEqual([]);
    const cal = (await get(`/admin/leave/calendar?from=${A.today}&to=${addDays(A.today, 20)}`, mgr).expect(200)).body
      .data;
    expect(cal[0].days.map((d: { date: string }) => d.date)).toEqual([d1, d2]);
    // phone pull: dataset leave
    await settled(h);
    const pull = (await get('/mobile/sync/pull?dataset=leave', field).expect(200)).body.data;
    expect(pull.changes.find((c: { id: string }) => c.id === r.id)).toMatchObject({
      entity: 'leave_request',
      record: { status: 'APPROVED' },
    });
    // weekly generation / impact see LEAVE days
    // cancel before it starts (owner) → RESTORE, rows removed, replanning cancelled, exceptions closed
    const c = (await send(`/mobile/leave/requests/${r.id}/cancel`, { version: lr.version }, field).expect(200)).body
      .data;
    expect(c.status).toBe('CANCELLED');
    expect(await balance()).toMatchObject({ used: 0, available: 3 });
    expect(await h.owner.attendanceDay.count({ where: { userId: A.userId, source: 'LEAVE', deletedAt: null } })).toBe(
      0,
    );
    expect((await h.owner.replanningEvent.findUniqueOrThrow({ where: { id: ev.id } })).status).toBe('CANCELLED');
    expect(await h.owner.exceptionEvent.count({ where: { replanningEventId: ev.id, status: 'OPEN' } })).toBe(0);
    const kinds = (
      await h.owner.leaveAccrual.findMany({ where: { requestId: r.id }, orderBy: { createdAt: 'asc' } })
    ).map((x) => x.kind);
    expect(kinds).toEqual(['PENDING_HOLD', 'PENDING_RELEASE', 'USE', 'RESTORE']);
  });

  it('manual decision without a rule; offline sync entity create / duplicate / withdraw; other organization', async () => {
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'leave_manager' },
      data: { status: 'INACTIVE' },
    });
    const op = syncOp({
      entity: 'leave_request',
      op: 'CREATE',
      payload: { typeCode: 'CASUAL', fromDate: d1, toDate: d1, toHalf: 'FIRST', reason: 'Doctor' },
      clientTime: new Date().toISOString(),
    });
    const [res] = await push([op]);
    expect(res!.status).toBe('ACCEPTED');
    expect(res!.serverRecord).toMatchObject({ id: op.entityId, status: 'PENDING', days: 0.5, approvalRequestId: null });
    expect((await push([op]))[0]!.status).toBe('DUPLICATE_ALREADY_PROCESSED');
    await send(`/admin/leave/requests/${op.entityId}/decision`, { decision: 'REJECT', version: 1 }, mgr).expect(400);
    await send(`/admin/leave/requests/${op.entityId}/decision`, { decision: 'APPROVE', version: 1 }, adminB).expect(
      404,
    );
    const ok = (
      await send(`/admin/leave/requests/${op.entityId}/decision`, { decision: 'APPROVE', version: 1 }, mgr).expect(200)
    ).body.data;
    expect(ok.status).toBe('APPROVED');
    expect(await balance()).toMatchObject({ used: 0.5, available: 2.5 });
    const half = await h.owner.attendanceDay.findFirstOrThrow({
      where: { userId: A.userId, date: new Date(`${d1}T00:00:00Z`), deletedAt: null },
    });
    expect(half).toMatchObject({ source: 'LEAVE', note: 'HALF_DAY' });
    // the afternoon of the same day is still free
    const op2 = syncOp({
      entity: 'leave_request',
      op: 'CREATE',
      payload: { typeCode: 'CASUAL', fromDate: d1, toDate: d1, fromHalf: 'SECOND', reason: 'Rest' },
      clientTime: new Date().toISOString(),
    });
    expect((await push([op2]))[0]!.status).toBe('ACCEPTED');
    const [w] = await push([
      syncOp({
        entity: 'leave_request',
        entityId: op2.entityId,
        op: 'ACTION',
        action: 'cancel',
        baseVersion: 1,
        payload: {},
        clientTime: new Date().toISOString(),
      }),
    ]);
    expect(w!.serverRecord).toMatchObject({ status: 'CANCELLED' });
    expect(await balance()).toMatchObject({ pending: 0, available: 2.5 });
    // web: the field employee cannot use the admin routes; another organization sees nothing
    await get('/admin/leave/requests', field).expect(403);
    expect((await get('/admin/leave/requests', adminB).expect(200)).body.data).toEqual([]);
  });

  it('accrual job: monthly accrual once, year end carry-forward / lapse', async () => {
    const job = h.app.get(LeaveAccrualJob);
    // last year: EARNED 12 left (carries, max 30), CASUAL 2 left (lapses)
    await send(
      '/admin/leave/balances/adjust',
      { userId: A.userId, typeCode: 'EARNED', year: year - 1, delta: 12, reason: 'Old' },
      admin,
    ).expect(200);
    await send(
      '/admin/leave/balances/adjust',
      { userId: A.userId, typeCode: 'CASUAL', year: year - 1, delta: 2, reason: 'Old' },
      admin,
    ).expect(200);
    const first = `${A.today.slice(0, 7)}-01`;
    const r1 = await job.runTenant(A.tenantId, { only: ['accrual'], day: first });
    expect(r1.accrued).toBeGreaterThanOrEqual(3);
    expect(r1).toMatchObject({ carried: 1, lapsed: 1 });
    const r2 = await job.runTenant(A.tenantId, { only: ['accrual'], day: first });
    expect(r2).toMatchObject({ accrued: 0, carried: 0, lapsed: 0 });
    const earned = await balance('EARNED');
    expect(earned.opening).toBe(12);
    expect(earned.accrued).toBe(1.25);
    const lapse = await h.owner.leaveAccrual.findFirstOrThrow({ where: { userId: A.userId, kind: 'LAPSE' } });
    expect(Number(lapse.amount)).toBe(2);
  });

  it('review M16: a posting to a closed leave year re-balances its year end (lapse / carry deltas)', async () => {
    const row = (typeCode: string, y: number) =>
      h.owner.leaveBalance.findFirstOrThrow({ where: { tenantId: A.tenantId, userId: A.userId, typeCode, year: y } });
    expect((await row('CASUAL', year - 1)).closedAt).not.toBeNull();
    // CASUAL does not carry: one more day released into the closed year lapses too
    await send(
      '/admin/leave/balances/adjust',
      { userId: A.userId, typeCode: 'CASUAL', year: year - 1, delta: 1, reason: 'Late release' },
      admin,
    ).expect(200);
    const lapses = await h.owner.leaveAccrual.findMany({
      where: { tenantId: A.tenantId, userId: A.userId, typeCode: 'CASUAL', year: year - 1, kind: 'LAPSE' },
    });
    expect(lapses.reduce((a, l) => a + Number(l.amount), 0)).toBe(3);
    const casual = await row('CASUAL', year - 1);
    expect(Number(casual.adjusted)).toBe(0); // +2 +1 adjusted, −3 lapsed
    // EARNED carried 12: two days taken back from the closed year → the carry shrinks by 2 in the new year
    await send(
      '/admin/leave/balances/adjust',
      { userId: A.userId, typeCode: 'EARNED', year: year - 1, delta: -2, reason: 'Backdated use' },
      admin,
    ).expect(200);
    const earned = await row('EARNED', year);
    expect(Number(earned.opening)).toBe(12);
    expect(Number(earned.adjusted)).toBe(-2);
    const back = await h.owner.leaveAccrual.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, typeCode: 'EARNED', year, kind: 'ADJUST' },
    });
    expect(back.periodKey).toMatch(new RegExp(`^YEAR_END:${year - 1}:`));
    expect(Number(back.amount)).toBe(-2);
  });

  it('no check-in by the cut-off → NO_CHECK_IN replanning to the manager; a late check-in cancels it', async () => {
    if (isSunday(A.today)) return; // no planned work on the weekly off
    await send('/admin/planning/daily/generate', { date: A.today, ownerUserIds: [A.userId] }, mgr).expect(200);
    await send('/admin/planning/daily/publish', { date: A.today, ownerUserIds: [A.userId] }, mgr).expect(200);
    const job = h.app.get(FieldMaintenanceJob);
    expect((await job.runTenant(A.tenantId, { only: ['noCheckIn'], day: A.today, hhmm: '10:00' })).noCheckIn).toBe(0);
    expect((await job.runTenant(A.tenantId, { only: ['noCheckIn'], day: A.today, hhmm: '11:30' })).noCheckIn).toBe(1);
    expect((await job.runTenant(A.tenantId, { only: ['noCheckIn'], day: A.today, hhmm: '12:00' })).noCheckIn).toBe(0);
    const ev = await h.owner.replanningEvent.findFirstOrThrow({ where: { userId: A.userId, trigger: 'NO_CHECK_IN' } });
    expect(ev).toMatchObject({ status: 'OPEN', ownerUserId: mgrId });
    expect(
      await h.owner.outboxEvent.count({
        where: { tenantId: A.tenantId, payload: { path: ['template'], equals: 'planning.no_check_in' } },
      }),
    ).toBe(1);
    const [ci] = await push([
      syncOp({
        entity: 'attendance',
        op: 'CREATE',
        payload: { date: A.today, checkInLat: 19.9976, checkInLng: 73.7899 },
        clientTime: new Date().toISOString(),
      }),
    ]);
    expect(ci!.status).toBe('ACCEPTED');
    expect((await h.owner.replanningEvent.findUniqueOrThrow({ where: { id: ev.id } })).status).toBe('CANCELLED');
    expect(await h.owner.exceptionEvent.count({ where: { replanningEventId: ev.id, status: 'OPEN' } })).toBe(0);
  });
});
