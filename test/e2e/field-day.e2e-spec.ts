import { vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { addDays, localTimeIn, todayIn } from '../../src/common/dates.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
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
import { plainJpeg } from '../support/files.js';

const api = '/api/v1';
type S = { headers: Record<string, string> };
type Res = {
  status: string;
  serverRecord?: Record<string, unknown>;
  serverVersion?: number;
  error?: { code: string; details?: unknown };
};

/**
 * PHASE9_CONTRACT §10.11 (module 11): one field day end to end through the real API, the way the phone and the web
 * call it — bootstrap → check-in (sync) → location consent + GPS batch → visit check-in, photo upload, completion →
 * task from the manager executed on the phone, closed on the web → expense claim submitted, approved in the inbox →
 * leave requested and approved (absence trigger) → manager's team live + live map → notifications → check-out.
 */
describeDb('E2E: a field day (Phase 9)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  const at = { lat: 19.9975, lng: 73.7898 }; // customer 0 of the seed

  const send = (path: string, body: object, s: S, key = randomUUID()) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send(body);
  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[]) =>
    (await send('/mobile/sync/push', { operations: ops, deviceTime: new Date().toISOString() }, field).expect(200)).body
      .data.results as Res[];
  const one = async (op: Record<string, unknown>) => (await push([syncOp(op)]))[0]!;

  beforeAll(async () => {
    // the check-in and the positions lie minutes before now, on the same field day: it is noon whenever the file runs
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(localTimeIn(todayIn('Asia/Kolkata'), '12:00', 'Asia/Kolkata'));
    h = await createHarness();
    A = await seedTestTenant(h, 'FDY');
    // production visit rules: attendance first, a photo to complete (no minimum duration in a test run)
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: {
          ...pd,
          visit: { ...(pd.visit ?? {}), requireAttendance: true, photoRequired: true, minDurationMin: 0 },
          // the run must not depend on the time of day (default tracking hours end at 19:00)
          gps: { ...(pd.gps ?? {}), trackingStart: '00:00', trackingEnd: '23:59' },
        } as never,
      },
    });
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('runs the whole day', async () => {
    // ── bootstrap: workflows offline, no team ──
    const boot = (await get('/mobile/bootstrap', field).expect(200)).body.data;
    expect(Object.keys(boot.workflows)).toEqual(expect.arrayContaining(['visit', 'task', 'expense_claim']));
    expect(boot.team).toEqual({ hasTeam: false, directCount: 0, subtreeCount: 0 });

    // ── a visit before attendance is blocked; check-in (sync) ──
    const v0 = A.visitIds[0]!;
    const vv = async () => (await h.owner.visit.findUniqueOrThrow({ where: { id: v0 } })).version;
    const early = await one({
      entity: 'visit',
      entityId: v0,
      op: 'ACTION',
      action: 'check_in',
      baseVersion: await vv(),
      payload: at,
    });
    expect(early).toMatchObject({
      status: 'REJECTED',
      error: { code: 'FORBIDDEN', details: { reason: 'ATTENDANCE_REQUIRED', permanent: true } },
    });
    const att = await one({
      entity: 'attendance',
      op: 'CREATE',
      // checked in 15 minutes ago (phone time; the GPS samples below fall inside the working window)
      clientTime: new Date(Date.now() - 15 * 60_000).toISOString(),
      payload: { date: A.today, checkInLat: at.lat, checkInLng: at.lng, accuracyM: 12 },
    });
    expect(att.status).toBe('ACCEPTED');
    const dayId = att.serverRecord!.id as string;
    expect((await get('/mobile/attendance/today', field).expect(200)).body.data).toMatchObject({
      day: { id: dayId },
    });

    // ── location: disclosure consent, then a GPS batch ──
    const cfg = (await get('/mobile/tracking/config', field).expect(200)).body.data;
    await send(
      '/mobile/tracking/consent',
      { disclosureVersion: cfg.consent.disclosureVersion, policyHash: cfg.consent.policyHash },
      field,
    ).expect(200);
    const samples = [6, 4, 2].map((m, i) => ({
      recordedAt: new Date(Date.now() - m * 60_000).toISOString(),
      lat: at.lat + i * 0.001,
      lng: at.lng + i * 0.001,
      accuracyM: 10,
      batteryPct: 80,
    }));
    const batchId = randomUUID();
    const gps = (
      await send(
        '/mobile/tracking/batches',
        { batchId, deviceTime: new Date().toISOString(), samples },
        field,
        batchId,
      ).expect(200)
    ).body.data;
    expect(gps).toMatchObject({ received: 3, stored: 3, active: true });

    // ── visit: check in at the shop, upload the shelf photo, complete with an order ──
    expect(
      (
        await one({
          entity: 'visit',
          entityId: v0,
          op: 'ACTION',
          action: 'check_in',
          baseVersion: await vv(),
          payload: at,
        })
      ).status,
    ).toBe('ACCEPTED');
    const photo = plainJpeg(`shelf ${randomUUID()}`);
    const sha = createHash('sha256').update(photo).digest('hex');
    const ticket = (
      await send(
        '/files/presign-upload',
        {
          purpose: 'VISIT_PHOTO',
          mime: 'image/jpeg',
          sizeBytes: photo.length,
          sha256: sha,
          parentType: 'visit',
          parentId: v0,
        },
        field,
      ).expect(200)
    ).body.data as { fileId: string; url: string; headers: Record<string, string> };
    await h
      .http()
      .put(new URL(ticket.url).pathname) // absolute link (simulator H2)
      .set('Content-Type', ticket.headers['Content-Type'] ?? 'image/jpeg')
      .send(photo)
      .expect(200);
    await h.http().post(`${api}/files/${ticket.fileId}/complete`).set(field.headers).send({ sha256: sha }).expect(200);
    const done = await one({
      entity: 'visit',
      entityId: v0,
      op: 'ACTION',
      action: 'complete',
      baseVersion: await vv(),
      payload: { photoFileIds: [ticket.fileId], outcomes: [{ code: 'ORDER', value: 1200 }], notes: '12 cases' },
    });
    expect(done.status, JSON.stringify(done.error)).toBe('ACCEPTED');
    expect(done.serverRecord).toMatchObject({ status: 'COMPLETED', productive: true, photoFileIds: [ticket.fileId] });
    const vRow = (await get(`/admin/visits/${v0}`, mgr).expect(200)).body.data;
    expect(vRow.status).toBe('COMPLETED');

    // ── task: manager assigns, the phone accepts / starts / submits with GPS, the manager closes ──
    const made = (
      await send(
        '/admin/tasks',
        {
          title: 'Collect dues',
          categoryCode: 'COLLECTION_FOLLOW_UP',
          dueAt: new Date(Date.now() + 86_400_000).toISOString(),
          customerId: A.customerIds[0],
          assignees: { userIds: [A.userId] },
        },
        mgr,
      ).expect(200)
    ).body.data as { tasks: { id: string }[] };
    const taskId = made.tasks[0]!.id;
    const pulled = (await get('/mobile/sync/pull?dataset=tasks', field).expect(200)).body.data.changes as {
      id: string;
      record?: Record<string, unknown>;
    }[];
    expect(pulled.find((c) => c.id === taskId)?.record).toMatchObject({ status: 'OPEN', statusCategory: 'OPEN' });
    const tv = async () => (await h.owner.task.findUniqueOrThrow({ where: { id: taskId } })).version;
    for (const [action, payload] of [
      ['accept', {}],
      ['start', {}],
      ['submit', { comment: 'Collected 5000', lat: at.lat, lng: at.lng }],
    ] as const) {
      const r = await one({ entity: 'task', entityId: taskId, op: 'ACTION', action, baseVersion: await tv(), payload });
      expect(r.status, action).toBe('ACCEPTED');
    }
    const closed = (
      await send(`/admin/tasks/${taskId}/transitions`, { action: 'close', version: await tv() }, mgr).expect(200)
    ).body.data;
    expect(closed.status).toBe('CLOSED');

    // ── expense claim: draft + submit on the phone, the manager approves in the inbox ──
    const draft = (
      await send(
        '/mobile/expense-claims',
        {
          title: 'Market day',
          periodFrom: A.today,
          periodTo: A.today,
          items: [{ typeCode: 'MISC', date: A.today, amount: 450, description: 'Parking + toll' }],
        },
        field,
      ).expect(200)
    ).body.data as { id: string; version: number };
    const sub = (
      await send(
        `/mobile/expense-claims/${draft.id}/transitions`,
        { action: 'submit', version: draft.version },
        field,
      ).expect(200)
    ).body.data as { status: string; approvalRequestId: string };
    expect(sub.status).toBe('SUBMITTED');

    // ── leave on the next working day: requested on the phone (weekly offs / holidays carry no leave) ──
    let tomorrow = '';
    let leave: { id: string; approvalRequestId: string } | null = null;
    for (let n = 1; !leave && n < 9; n++) {
      tomorrow = addDays(A.today, n);
      const r = await send(
        '/mobile/leave/requests',
        { typeCode: 'UNPAID', fromDate: tomorrow, toDate: tomorrow, reason: 'Family' },
        field,
      );
      if (r.status === 200) leave = r.body.data;
    }
    if (!leave) throw new Error('no working day found for the leave');

    // ── the manager's inbox: claim (amount + subject) and leave (period); both approved ──
    const inbox = (await get('/approvals/inbox', mgr).expect(200)).body.data as {
      id: string;
      version: number;
      entityKey: string;
      recordId: string;
      amount: { value: number } | null;
      period: { start: string; end: string } | null;
      subject: { id: string } | null;
    }[];
    const claimItem = inbox.find((i) => i.recordId === draft.id)!;
    expect(claimItem).toMatchObject({ entityKey: 'expense_claim', amount: { value: 450 }, subject: { id: A.userId } });
    const leaveItem = inbox.find((i) => i.recordId === leave.id)!;
    expect(leaveItem.period).toMatchObject({ start: tomorrow, end: tomorrow });
    for (const i of [claimItem, leaveItem])
      await send(
        `/approvals/requests/${i.id}/actions`,
        { action: 'APPROVE', version: i.version, operationId: randomUUID(), comment: 'OK' },
        mgr,
      ).expect(201);
    expect((await get(`/mobile/expense-claims/${draft.id}`, field).expect(200)).body.data.status).toBe('APPROVED');
    expect((await h.owner.leaveRequest.findUniqueOrThrow({ where: { id: leave.id } })).status).toBe('APPROVED');
    expect(
      await h.owner.attendanceDay.count({
        where: { tenantId: A.tenantId, userId: A.userId, source: 'LEAVE', date: new Date(`${tomorrow}T00:00:00Z`) },
      }),
    ).toBe(1);
    expect((await get('/approvals/inbox/count', mgr).expect(200)).body.data).toMatchObject({ mine: 0 });

    // ── manager monitoring: team live + live map ──
    const live = (await get('/admin/team/live', mgr).expect(200)).body.data;
    const me = live.people.find((p: { userId: string }) => p.userId === A.userId);
    expect(me).toMatchObject({
      attendance: { state: 'CHECKED_IN' },
      visits: { done: 1 },
      tasks: { overdue: 0 },
    });
    expect(me.tracking).not.toBeNull();
    expect(me.flags).not.toContain('NOT_CHECKED_IN');
    const map = (await get('/admin/tracking/live', admin).expect(200)).body.data as { userId: string }[];
    expect(map.map((p) => p.userId)).toContain(A.userId);

    // ── notifications reached the phone (task assigned, claim + leave decided) ──
    await h.app.get(OutboxDispatcher).drain(new Date(), { tenantId: A.tenantId });
    const notes = (await get('/me/notifications', field).expect(200)).body.data as {
      eventCode?: string;
      event?: string;
    }[];
    expect(notes.length).toBeGreaterThanOrEqual(3);

    // ── check-out ──
    const day = await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: dayId } });
    const out = await one({
      entity: 'attendance',
      entityId: dayId,
      op: 'UPDATE',
      baseVersion: day.version,
      payload: { checkOut: true, checkOutLat: at.lat, checkOutLng: at.lng, accuracyM: 15 },
    });
    expect(out.status).toBe('ACCEPTED');
    expect(out.serverRecord!.checkOutAt).toBeTruthy();
  });
});
