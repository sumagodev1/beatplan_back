import { randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
import { FieldMaintenanceJob } from '../../src/jobs/field-jobs.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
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
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';
import { planVisits } from '../support/planned.js';

const api = '/api/v1';
type Res = {
  operationId: string;
  status: string;
  serverRecord?: Record<string, unknown>;
  serverVersion?: number;
  error?: { code: string; details?: Record<string, unknown> };
};

describeDb('Phase 9 module 3 — attendance + corrections (§3 / §11.3)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let fieldB: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  const near = { checkInLat: 19.9976, checkInLng: 73.7899 };
  const far = { checkInLat: 19.9, checkInLng: 73.6 };

  const push = async (s: Session, ops: Record<string, unknown>[], deviceTime?: string) =>
    (
      await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set(s.headers)
        .send({ operations: ops, ...(deviceTime ? { deviceTime } : {}) })
        .expect(200)
    ).body.data.results as Res[];
  const setPolicy = async (tenantId: string, patch: Record<string, Record<string, unknown>>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    const next: Record<string, unknown> = { ...pd };
    for (const [k, v] of Object.entries(patch)) next[k] = { ...(pd[k] ?? {}), ...v };
    await h.owner.tenant.update({ where: { id: tenantId }, data: { policyDefaults: next as Prisma.InputJsonObject } });
  };
  const checkIn = (date: string, extra: Record<string, unknown> = {}, clientTime = new Date().toISOString()) =>
    syncOp({ entity: 'attendance', op: 'CREATE', payload: { date, ...near, ...extra }, clientTime });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9A');
    B = await seedTestTenant(h, 'P9B');
    field = await login(h, A.code);
    fieldB = await login(h, B.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    await planVisits(h, A.tenantId, A.userId, A.today);
  });
  afterAll(async () => h?.close());

  it('check-in: server status, FIRST_CUSTOMER geofence, selfie flag, event + audit; mobile today', async () => {
    const [r] = await push(field, [checkIn(A.today, { accuracyM: 12, isMock: false })]);
    expect(r!.status).toBe('ACCEPTED');
    const rec = r!.serverRecord!;
    expect(rec).toMatchObject({ date: A.today, source: 'SYNC', breakMinutes: 0 });
    expect(rec.flags).toContain('SELFIE_MISSING');
    expect(rec.checkInGeofence).toMatchObject({
      result: 'INSIDE',
      anchor: 'FIRST_CUSTOMER',
      customerId: A.customerIds[0],
    });
    expect(typeof rec.statusCode).toBe('string');
    expect(rec.expectedStart).toBeTruthy();
    expect(rec).not.toHaveProperty('userId');
    const ev = await h.owner.attendanceEvent.findMany({ where: { dayId: rec.id as string } });
    expect(ev.map((e) => e.kind)).toEqual(['CHECK_IN']);
    expect(
      await h.owner.auditLog.count({
        where: { tenantId: A.tenantId, action: 'attendance.check_in', entityId: rec.id as string },
      }),
    ).toBe(1);

    const t = (await h.http().get(`${api}/mobile/attendance/today`).set(field.headers).expect(200)).body.data;
    expect(t.day.id).toBe(rec.id);
    expect(t.policy).toMatchObject({ selfieRequired: true, geofenceRequired: true, anchor: 'FIRST_CUSTOMER' });
    expect(t.anchors[0]).toMatchObject({ kind: 'FIRST_CUSTOMER' });
    const s = (await h.http().get(`${api}/mobile/attendance/day-summary`).set(field.headers).expect(200)).body.data;
    expect(s.visits.planned).toBeGreaterThan(0);
    expect(s.checkInAt).toBeTruthy();
    // second check-in the same day
    const [dup] = await push(field, [checkIn(A.today)]);
    expect(dup!.status).toBe('REJECTED');
    // web cannot read the phone route
    await h.http().get(`${api}/mobile/attendance/today`).set(mgr.headers).expect(403);
  });

  it('check-out with deviceTime skew correction; breaks need the policy', async () => {
    const day = await h.owner.attendanceDay.findFirstOrThrow({
      where: { userId: A.userId, date: new Date(`${A.today}T00:00:00Z`) },
    });
    const [b] = await push(field, [
      syncOp({
        entity: 'attendance',
        entityId: day.id,
        op: 'ACTION',
        action: 'break_start',
        baseVersion: day.version,
        payload: {},
        clientTime: new Date().toISOString(),
      }),
    ]);
    expect(b!.status).toBe('REJECTED');
    expect(b!.error!.details).toMatchObject({ issues: [{ code: 'NOT_ALLOWED' }] });
    // phone clock 3 minutes ahead, the operation was recorded 2 minutes ago (phone time)
    const now = Date.now();
    const deviceTime = new Date(now + 180_000).toISOString();
    const clientTime = new Date(now + 180_000 - 120_000).toISOString();
    const [r] = await push(
      field,
      [
        syncOp({
          entity: 'attendance',
          entityId: day.id,
          op: 'UPDATE',
          baseVersion: day.version,
          payload: { checkOut: true, checkOutLat: 19.99, checkOutLng: 73.78, accuracyM: 500 },
          clientTime,
        }),
      ],
      deviceTime,
    );
    expect(r!.status).toBe('ACCEPTED');
    // corrected time = client − skew ≈ now − 2 min, bounded below by the check-in a moment ago
    const out = Date.parse(r!.serverRecord!.checkOutAt as string);
    expect(out).toBeLessThanOrEqual(Date.now());
    expect(out).toBeGreaterThanOrEqual(Date.parse(r!.serverRecord!.checkInAt as string));
    expect(r!.serverRecord!.clientCheckOutAt).toBe(new Date(clientTime).toISOString());
    expect(r!.serverRecord!.flags).toContain('LOW_ACCURACY');
    expect(r!.serverRecord!.workedMinutes).toBeGreaterThanOrEqual(0);
    // stale version → CONFLICT with the server copy
    const [c] = await push(field, [
      syncOp({
        entity: 'attendance',
        entityId: day.id,
        op: 'UPDATE',
        baseVersion: day.version,
        payload: { checkOut: true },
        clientTime: new Date().toISOString(),
      }),
    ]);
    expect(c!.status).toBe('CONFLICT');
  });

  it('rules: open day, mock / geofence / selfie BLOCK, offline not allowed, skew flag, selfie reference pending', async () => {
    const d5 = addDays(B.today, -5);
    const d4 = addDays(B.today, -4);
    const [open] = await push(fieldB, [checkIn(d5, {}, new Date(Date.now() - 5 * 86_400_000).toISOString())]);
    expect(open!.status).toBe('ACCEPTED');
    expect(open!.serverRecord!.flags).toContain('OFFLINE');
    const [conf] = await push(fieldB, [checkIn(d4)]);
    expect(conf!.status).toBe('REJECTED');
    expect(conf!.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'OPEN_DAY_EXISTS', dayId: open!.serverRecord!.id, date: d5 },
    });
    await push(fieldB, [
      syncOp({
        entity: 'attendance',
        entityId: open!.serverRecord!.id,
        op: 'UPDATE',
        baseVersion: open!.serverVersion,
        payload: { checkOut: true },
        clientTime: new Date(Date.now() - 4.9 * 86_400_000).toISOString(),
      }),
    ]);

    await setPolicy(B.tenantId, {
      gps: { mockLocationAction: 'BLOCK' },
      attendance: { outsideGeofenceAction: 'BLOCK', selfieMissingAction: 'BLOCK' },
    });
    const [mock] = await push(fieldB, [checkIn(B.today, { isMock: true })]);
    expect(mock!).toMatchObject({
      status: 'REJECTED',
      error: { details: { reason: 'MOCK_LOCATION', permanent: true } },
    });
    const [geo] = await push(fieldB, [checkIn(B.today, far)]);
    expect(geo!).toMatchObject({
      status: 'REJECTED',
      error: { details: { reason: 'OUTSIDE_GEOFENCE', permanent: true } },
    });
    expect(geo!.error!.details!.distanceM).toBeGreaterThan(300);
    const [selfie] = await push(fieldB, [checkIn(B.today)]);
    expect(selfie!).toMatchObject({
      status: 'REJECTED',
      error: { code: 'EVIDENCE_REQUIRED', details: { missing: ['selfie'] } },
    });
    // nothing was written by the refused operations
    expect(
      await h.owner.attendanceDay.count({ where: { tenantId: B.tenantId, date: new Date(`${B.today}T00:00:00Z`) } }),
    ).toBe(0);
    // selfie reference before the upload → pending file row on the day, flag
    const fileId = randomUUID();
    const [ok] = await push(
      fieldB,
      [checkIn(B.today, { selfieFileId: fileId })],
      new Date(Date.now() + 3 * 3_600_000).toISOString(),
    );
    expect(ok!.status).toBe('ACCEPTED');
    expect(ok!.serverRecord!.flags).toEqual(expect.arrayContaining(['EVIDENCE_PENDING_UPLOAD', 'CLOCK_SKEW']));
    expect(await h.owner.fileMetadata.findUnique({ where: { id: fileId } })).toMatchObject({
      status: 'PENDING_UPLOAD',
      parentType: 'attendance_day',
      parentId: ok!.serverRecord!.id,
    });
    await setPolicy(B.tenantId, { attendance: { offlineAllowed: false } });
    await h.owner.tenant.update({
      where: { id: B.tenantId },
      data: {
        policyDefaults: {
          ...((await h.owner.tenant.findUniqueOrThrow({ where: { id: B.tenantId } })).policyDefaults as object),
          allowOfflineAttendance: false,
        },
      },
    });
    const [off] = await push(fieldB, [
      syncOp({
        entity: 'attendance',
        entityId: ok!.serverRecord!.id,
        op: 'UPDATE',
        baseVersion: ok!.serverVersion,
        payload: { checkOut: true },
        clientTime: new Date(Date.now() - 3_600_000).toISOString(),
      }),
    ]);
    expect(off!).toMatchObject({
      status: 'REJECTED',
      error: { details: { reason: 'OFFLINE_NOT_ALLOWED', permanent: true } },
    });
  });

  it('corrections: validation, engine routing → manager approves → day corrected; pending conflict; offline entity + cancel', async () => {
    const y = addDays(A.today, -1);
    const post = (body: Record<string, unknown>, s: Session = field) =>
      h
        .http()
        .post(`${api}/mobile/attendance/corrections`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    expect(
      (await post({ date: addDays(A.today, 1), kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' }).expect(400)).body.error
        .details[0].code,
    ).toBe('FUTURE_DAY');
    expect(
      (await post({ date: addDays(A.today, -30), kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' }).expect(400)).body
        .error.details[0],
    ).toMatchObject({ code: 'OUTSIDE_WINDOW', params: { days: 7 } });
    expect(
      (await post({ date: y, kind: 'MARK_PRESENT', reasonCode: 'OTHER' }).expect(400)).body.error.details[0].code,
    ).toBe('REMARK_REQUIRED');
    expect(
      (await post({ date: y, kind: 'MISSED_CHECK_IN', reasonCode: 'NO_NETWORK' }).expect(400)).body.error.details[0]
        .code,
    ).toBe('REQUIRED');
    const inAt = new Date(`${y}T09:35:00+05:30`).toISOString();
    const outAt = new Date(`${y}T18:40:00+05:30`).toISOString();
    const c = (
      await post({
        date: y,
        kind: 'WRONG_TIME',
        requestedCheckInAt: inAt,
        requestedCheckOutAt: outAt,
        reasonCode: 'FORGOT_CHECK_IN',
      }).expect(200)
    ).body.data;
    expect(c).toMatchObject({
      status: 'PENDING',
      statusLabels: { en: 'Pending' },
      userId: A.userId,
      kind: 'WRONG_TIME',
    });
    expect(c.approvalRequestId).toBeTruthy();
    expect(
      (await post({ date: y, kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' }).expect(409)).body.error.details.reason,
    ).toBe('CORRECTION_PENDING');
    // manual decision refused while the engine routes it
    expect(
      (
        await h
          .http()
          .post(`${api}/admin/attendance/corrections/${c.id}/decision`)
          .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
          .send({ decision: 'APPROVE', version: 1 })
          .expect(409)
      ).body.error.details.reason,
    ).toBe('APPROVAL_PENDING');
    // the manager sees it in the approvals inbox and approves
    const inbox = (await h.http().get(`${api}/approvals/inbox`).set(mgr.headers).expect(200)).body.data as {
      id: string;
      entityKey: string;
      version: number;
    }[];
    const item = inbox.find((i) => i.id === c.approvalRequestId)!;
    expect(item.entityKey).toBe('attendance_correction');
    await h
      .http()
      .post(`${api}/approvals/requests/${item.id}/actions`)
      .set({ ...mgr.headers, 'Idempotency-Key': randomUUID() })
      .send({ action: 'APPROVE', version: item.version, operationId: randomUUID() })
      .expect(201);
    const fixed = await h.owner.attendanceDay.findFirstOrThrow({
      where: { userId: A.userId, date: new Date(`${y}T00:00:00Z`) },
    });
    expect(fixed.checkInAt!.toISOString()).toBe(inAt);
    expect(fixed.flags).toContain('CORRECTED');
    expect(fixed.source).toBe('CORRECTION');
    expect(await h.owner.attendanceEvent.count({ where: { dayId: fixed.id, kind: 'CORRECTION_APPLIED' } })).toBe(1);
    const list = (
      await h.http().get(`${api}/admin/attendance/corrections?status=APPROVED`).set(mgr.headers).expect(200)
    ).body.data;
    expect(list.find((x: { id: string }) => x.id === c.id)).toMatchObject({ status: 'APPROVED', dayId: fixed.id });

    // offline correction (sync entity) + cancel; without a rule the admin decides manually
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'attendance_correction_manager' },
      data: { status: 'INACTIVE' },
    });
    const d2 = addDays(A.today, -2);
    const op = syncOp({
      entity: 'attendance_correction',
      op: 'CREATE',
      payload: { date: d2, kind: 'MARK_PRESENT', reasonCode: 'APP_PROBLEM' },
      clientTime: new Date().toISOString(),
    });
    const [r] = await push(field, [op]);
    expect(r!.status).toBe('ACCEPTED');
    expect(r!.serverRecord).toMatchObject({ id: op.entityId, status: 'PENDING', approvalRequestId: null });
    const [again] = await push(field, [op]);
    expect(again!.status).toBe('DUPLICATE_ALREADY_PROCESSED');
    const [cx] = await push(field, [
      syncOp({
        entity: 'attendance_correction',
        entityId: op.entityId,
        op: 'ACTION',
        action: 'cancel',
        baseVersion: 1,
        payload: {},
        clientTime: new Date().toISOString(),
      }),
    ]);
    expect(cx!.serverRecord).toMatchObject({ status: 'CANCELLED' });
    const m = (await post({ date: d2, kind: 'MARK_PRESENT', reasonCode: 'APP_PROBLEM' }).expect(200)).body.data;
    await h
      .http()
      .post(`${api}/admin/attendance/corrections/${m.id}/decision`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ decision: 'REJECT', version: 1 })
      .expect(400);
    const dec = (
      await h
        .http()
        .post(`${api}/admin/attendance/corrections/${m.id}/decision`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ decision: 'APPROVE', version: 1 })
        .expect(200)
    ).body.data;
    expect(dec.status).toBe('APPROVED');
    const present = await h.owner.attendanceDay.findFirstOrThrow({
      where: { userId: A.userId, date: new Date(`${d2}T00:00:00Z`) },
    });
    expect(present.statusCode).toBe('PRESENT');
    // other organization: invisible
    await h
      .http()
      .post(`${api}/admin/attendance/corrections/${m.id}/decision`)
      .set({ ...adminB.headers, 'Idempotency-Key': randomUUID() })
      .send({ decision: 'APPROVE', version: 2 })
      .expect(404);
  });

  it('jobs: auto check-out at the policy time, day close fills absent / off days', async () => {
    const job = h.app.get(FieldMaintenanceJob);
    const d3 = addDays(A.today, -3);
    // a fixed morning time (now − 3 days fell after the 22:00 auto check-out when the suite ran between 22:00 and 24:00)
    const [r] = await push(field, [checkIn(d3, {}, new Date(`${d3}T10:00:00+05:30`).toISOString())]);
    expect(r!.status).toBe('ACCEPTED');
    // people joined before the closed days (no rows are made for days before an employee existed)
    await h.owner.user.updateMany({
      where: { tenantId: A.tenantId },
      data: { createdAt: new Date(Date.now() - 30 * 86_400_000) },
    });
    const res = await job.runTenant(A.tenantId, { only: ['autoCheckout', 'dayClose'] });
    expect(res.daysClosed).toBeGreaterThanOrEqual(2);
    expect(res.autoCheckedOut).toBeGreaterThanOrEqual(1);
    const closed = await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: r!.serverRecord!.id as string } });
    expect(closed).toMatchObject({ autoCheckedOut: true });
    expect(closed.flags).toContain('AUTO_CHECKOUT');
    expect(closed.checkOutAt!.toISOString()).toBe(new Date(`${d3}T22:00:00+05:30`).toISOString());
    // the manager of the field user got a closed / absent row for the days without check-in
    const made = await h.owner.attendanceDay.findMany({
      where: { tenantId: A.tenantId, source: { in: ['JOB', 'CALENDAR'] } },
    });
    expect(made.length).toBe(res.daysClosed);
    for (const row of made) expect(['ABSENT', 'WEEKLY_OFF', 'HOLIDAY']).toContain(row.statusCode);
    expect(await h.owner.attendanceEvent.count({ where: { tenantId: A.tenantId, kind: 'DAY_CLOSED' } })).toBe(
      made.length,
    );
    const again = await job.runTenant(A.tenantId, { only: ['dayClose'] });
    expect(again.daysClosed ?? 0).toBe(0);
    // a day of 3 days ago: no message now (Phase 11 B3e, §2.6; the message for yesterday: phase11-day-close)
    expect(
      await h.owner.outboxEvent.count({
        where: {
          tenantId: A.tenantId,
          eventType: 'notification.requested',
          payload: { path: ['templateKey'], equals: 'attendance.auto_checkout' },
        },
      }),
    ).toBe(0);
  });

  it('review H1 / SEC9-L3: date must match the recorded time, closed past days refused, NO_DEVICE_TIME flag', async () => {
    // online push (server time = now) for a date 10 days back → DATE_MISMATCH, nothing written
    const back = addDays(A.today, -10);
    const [mm] = await push(field, [checkIn(back)]);
    expect(mm!).toMatchObject({
      status: 'REJECTED',
      error: { details: { reason: 'DATE_MISMATCH', recordedDate: A.today } },
    });
    expect(
      await h.owner.attendanceDay.count({ where: { userId: A.userId, date: new Date(`${back}T00:00:00Z`) } }),
    ).toBe(0);
    // a past day closed by the day-close job is never replaced by a late check-in
    const tpl = await h.owner.attendanceDay.findFirstOrThrow({
      where: { tenantId: A.tenantId, source: { in: ['JOB', 'CALENDAR'] } },
    });
    const day = addDays(A.today, -12);
    const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = tpl;
    const closed = await h.owner.attendanceDay.create({
      data: {
        ...(rest as unknown as Prisma.AttendanceDayUncheckedCreateInput),
        id: randomUUID(),
        userId: A.userId,
        date: new Date(`${day}T00:00:00Z`),
      },
    });
    const [dc] = await push(field, [checkIn(day, {}, new Date(`${day}T10:00:00+05:30`).toISOString())]);
    expect(dc!).toMatchObject({ error: { details: { reason: 'DAY_CLOSED', dayId: closed.id } } });
    expect((await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: closed.id } })).source).toBe(closed.source);
    // the backdated check-in of the jobs test had no deviceTime → reviewable flag
    const late = await h.owner.attendanceDay.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, date: new Date(`${addDays(A.today, -3)}T00:00:00Z`) },
    });
    expect(late.flags).toEqual(expect.arrayContaining(['OFFLINE', 'NO_DEVICE_TIME']));
  });

  it('UI H5: correction on behalf — routed through the workflow, the filer never decides it, scope + audit', async () => {
    const post = (body: Record<string, unknown>, s: WebSession | Session = mgr) =>
      h
        .http()
        .post(`${api}/admin/attendance/corrections`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const rule = { tenantId: A.tenantId, key: 'attendance_correction_manager' };
    await h.owner.approvalRule.updateMany({ where: rule, data: { status: 'ACTIVE' } });
    const date = addDays(A.today, -4);
    const c = (await post({ userId: A.userId, date, kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' }).expect(200)).body
      .data as { id: string; userId: string; status: string; approvalRequestId: string | null; version: number };
    expect(c).toMatchObject({ userId: A.userId, status: 'PENDING' });
    expect(c.approvalRequestId).toBeTruthy();
    const req = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: c.approvalRequestId! } });
    expect((req.recordSnapshot as { data: Record<string, unknown> }).data.requestedBy).toBeTruthy();
    expect(req.ownerUserId).toBe(A.userId);
    // the filer does not get it to decide
    const inbox = (await h.http().get(`${api}/approvals/inbox`).set(mgr.headers).expect(200)).body.data as {
      id: string;
    }[];
    expect(inbox.map((i) => i.id)).not.toContain(c.approvalRequestId);
    // web round 7: the row says who filed it (clients hide Approve / Reject when it is me)
    const mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    expect(c).toMatchObject({ requestedBy: mgrId, requestedByName: expect.any(String) as string });
    const listed = (await h.http().get(`${api}/admin/attendance/corrections`).set(admin.headers).expect(200)).body
      .data as { id: string; userId: string; requestedBy: string }[];
    expect(listed.find((x) => x.id === c.id)!.requestedBy).toBe(mgrId);
    const own = listed.find((x) => x.userId === A.userId && x.id !== c.id);
    if (own) expect(own.requestedBy).toBe(A.userId);
    expect(
      await h.owner.auditLog.count({
        where: { tenantId: A.tenantId, entityId: c.id, metadata: { path: ['onBehalfOf'], equals: A.userId } },
      }),
    ).toBe(1);
    // outside my scope (another organization's person) → 404; phone token refused
    const other = await h.owner.user.findFirstOrThrow({ where: { tenantId: B.tenantId }, select: { id: true } });
    await post({ userId: other.id, date, kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' }).expect(404);
    await post({ userId: A.userId, date, kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' }, field).expect(403);
    // without a rule the filer still cannot decide it directly
    await h.owner.approvalRule.updateMany({ where: rule, data: { status: 'INACTIVE' } });
    const d5 = addDays(A.today, -5);
    const m = (await post({ userId: A.userId, date: d5, kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' }).expect(200))
      .body.data as { id: string; version: number; approvalRequestId: string | null };
    expect(m.approvalRequestId).toBeNull();
    await h
      .http()
      .post(`${api}/admin/attendance/corrections/${m.id}/decision`)
      .set({ ...mgr.headers, 'Idempotency-Key': randomUUID() })
      .send({ decision: 'APPROVE', version: m.version })
      .expect(403);
  });

  it('P11-B212: with att.correction.request alone the web list gives only my own requests', async () => {
    const TEAM = ['att.correction.approve', 'att.record.view'];
    type Row = { id: string; userId: string };
    let n = 0;
    /** a person with a web role of exactly these permissions; the scope is the whole organization on purpose */
    const person = async (tenantId: string, code: string, keys: string[]) => {
      n++;
      const role = await h.owner.role.create({
        data: {
          tenantId,
          key: `B212_${n}`,
          status: 'ACTIVE',
          confirmedAt: new Date(),
          name: `B212 ${n}`,
          dataScope: 'ORG',
          permissionKeys: ['portal.employee.access', ...keys],
          calculatedChannel: 'WEB',
          confirmedChannel: 'WEB',
        },
      });
      const mobile = `90000212${String(n).padStart(2, '0')}`;
      const u = await h.owner.user.create({
        data: { tenantId, employeeCode: `B212-${n}`, name: `B212 person ${n}`, mobile, status: 'ACTIVE' },
      });
      await h.owner.userRole.create({ data: { tenantId, userId: u.id, roleId: role.id } });
      return { id: u.id, s: await webOtpLogin(h, code, mobile) };
    };
    const list = (s: WebSession, query = '') =>
      h.http().get(`${api}/admin/attendance/corrections${query}`).set(s.headers);
    const request = async (s: WebSession, back: number) =>
      (
        await h
          .http()
          .post(`${api}/admin/attendance/corrections`)
          .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
          .send({ date: addDays(A.today, -back), kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' })
          .expect(200)
      ).body.data as Row;

    const me = await person(A.tenantId, A.code, ['att.correction.request']);
    const colleague = await person(A.tenantId, A.code, ['att.correction.request']);
    const foreign = await person(B.tenantId, B.code, ['att.correction.request']);
    const none = await person(A.tenantId, A.code, ['att.record.mark']);
    const viewer = await person(A.tenantId, A.code, ['att.record.view', 'att.correction.request']);
    const mine = [await request(me.s, 1), await request(me.s, 2)].map((r) => r.id).sort();
    const theirs = await request(colleague.s, 1);
    await request(foreign.s, 1);

    // own: with my id and without one, the same two rows, the same total, the same columns as the approver sees
    for (const q of ['', `?userId=${me.id}`]) {
      const r = (await list(me.s, q).expect(200)).body as { data: Row[]; pagination: { total: number } };
      expect(r.data.map((x) => x.id).sort()).toEqual(mine);
      expect(r.pagination.total).toBe(2);
    }
    const one = (await list(me.s, `?from=${addDays(A.today, -1)}&status=PENDING&pageSize=1`).expect(200)).body
      .data as Row[];
    expect(one).toHaveLength(1);
    // a colleague, a person of another organization, an id that does not exist: the same 403 as before
    for (const other of [colleague.id, foreign.id, randomUUID()]) {
      const r = await list(me.s, `?userId=${other}`).expect(403);
      expect(r.body.error).toMatchObject({ code: 'FORBIDDEN', details: { anyOf: TEAM } });
    }
    // no permission for corrections at all
    await list(none.s).expect(403);
    await list(none.s, `?userId=${none.id}`).expect(403);
    // the other organization sees only its own person's request
    const abroad = (await list(foreign.s).expect(200)).body.data as Row[];
    expect(abroad.map((x) => x.userId)).toEqual([foreign.id]);
    // unchanged: a team permission reads the people in its scope, also together with att.correction.request
    const team = (await list(viewer.s, '?pageSize=200').expect(200)).body.data as Row[];
    expect(team.map((x) => x.id)).toEqual(expect.arrayContaining([...mine, theirs.id]));
    const byId = (await list(viewer.s, `?userId=${colleague.id}`).expect(200)).body.data as Row[];
    expect(byId.map((x) => x.id)).toEqual([theirs.id]);
    // the decision stays with the approver
    await h
      .http()
      .post(`${api}/admin/attendance/corrections/${theirs.id}/decision`)
      .set({ ...me.s.headers, 'Idempotency-Key': randomUUID() })
      .send({ decision: 'APPROVE', version: 0 })
      .expect(403);
  });

  it('web round 7: nav item me-attendance opens for any permission GET /me/attendance accepts', async () => {
    const nav = await h.owner.navigationItem.findFirstOrThrow({
      where: { key: 'me-attendance', surface: 'WEB_EMPLOYEE' },
    });
    expect([...nav.permissionKeys].sort()).toEqual(['att.correction.request', 'att.record.mark', 'att.record.view']);
  });

  it('web ask: GET /me/attendance — my own days with shift; phone token refused; range capped', async () => {
    const from = addDays(A.today, -6);
    const mine = (await h.http().get(`${api}/me/attendance?from=${from}&to=${A.today}`).set(mgr.headers).expect(200))
      .body.data as { userId: string; days: { date: string }[] };
    expect(mine.userId).not.toBe(A.userId);
    expect(mine.days.map((d) => d.date)).toEqual(Array.from({ length: 7 }, (_, i) => addDays(from, i)));
    await h.http().get(`${api}/me/attendance?from=${from}&to=${A.today}`).set(field.headers).expect(403);
    await h
      .http()
      .get(`${api}/me/attendance?from=${addDays(A.today, -60)}&to=${A.today}`)
      .set(mgr.headers)
      .expect(400);
  });

  it('web: register, team today, day detail (audited), export; permissions, scope, isolation, module off', async () => {
    const from = addDays(A.today, -6);
    const reg = await h
      .http()
      .get(`${api}/admin/attendance/register?from=${from}&to=${A.today}`)
      .set(mgr.headers)
      .expect(200);
    const me = reg.body.data.find((r: { userId: string }) => r.userId === A.userId);
    expect(me.days.length).toBeGreaterThanOrEqual(3);
    expect(me.totals.workedMinutes).toBeGreaterThan(0);
    expect(reg.body.pagination.total).toBeGreaterThanOrEqual(1);
    await h
      .http()
      .get(`${api}/admin/attendance/register?from=${addDays(A.today, -40)}&to=${A.today}`)
      .set(mgr.headers)
      .expect(400);
    const today = (await h.http().get(`${api}/admin/attendance/today`).set(mgr.headers).expect(200)).body.data;
    expect(today.people.find((p: { userId: string }) => p.userId === A.userId).state).toBe('CHECKED_OUT');
    const dayId = me.days.find((d: { date: string }) => d.date === A.today).dayId;
    const det = (await h.http().get(`${api}/admin/attendance/days/${dayId}`).set(mgr.headers).expect(200)).body.data;
    expect(det.events.map((e: { kind: string }) => e.kind)).toEqual(['CHECK_IN', 'CHECK_OUT']);
    expect(det.visits.planned).toBeGreaterThan(0);
    expect(
      await h.owner.auditLog.count({
        where: { tenantId: A.tenantId, action: 'attendance.day_viewed', entityId: dayId },
      }),
    ).toBe(1);
    await h.http().get(`${api}/admin/attendance/days/${dayId}`).set(adminB.headers).expect(404);
    const ex = (
      await h
        .http()
        .post(`${api}/admin/attendance/exports`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ from, to: A.today })
        .expect(200)
    ).body.data;
    expect(ex).toMatchObject({ kind: 'attendance', status: 'DONE' });
    expect(ex.rowCount).toBeGreaterThan(0);
    expect(await h.owner.fileMetadata.findUnique({ where: { id: ex.fileId } })).toMatchObject({
      purpose: 'EXPORT',
      parentType: 'export_job',
      status: 'READY',
    });

    await h.http().get(`${api}/admin/attendance/register?from=${from}&to=${A.today}`).set(field.headers).expect(403);
    const b = (
      await h.http().get(`${api}/admin/attendance/register?from=${from}&to=${A.today}`).set(adminB.headers).expect(200)
    ).body.data;
    expect(b.find((r: { userId: string }) => r.userId === A.userId)).toBeUndefined();

    // attendance module off: phone reads 403, push BLOCKED_BY_POLICY (not recorded)
    await h.owner.tenantEntitlementOverride.upsert({
      where: { tenantId_featureKey: { tenantId: B.tenantId, featureKey: 'attendance' } },
      create: { tenantId: B.tenantId, featureKey: 'attendance', enabled: false, reason: 'test' },
      update: { enabled: false },
    });
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    expect((await h.http().get(`${api}/mobile/attendance/today`).set(fieldB.headers).expect(403)).body.error.code).toBe(
      'MODULE_NOT_ENABLED',
    );
    const [blk] = await push(fieldB, [checkIn(addDays(B.today, -1))]);
    expect(blk!).toMatchObject({ status: 'BLOCKED_BY_POLICY', error: { code: 'MODULE_NOT_ENABLED' } });
    expect((await h.http().get(`${api}/admin/attendance/today`).set(adminB.headers).expect(403)).body.error.code).toBe(
      'MODULE_NOT_ENABLED',
    );
  });
});
