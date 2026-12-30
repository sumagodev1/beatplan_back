import { randomUUID } from 'node:crypto';
import {
  ANDROID,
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
 * Phase 10 step N.5 (PHASE10_CONTRACT §7.4, module B4): "Start field work" (S04-457), deviceTime required from a
 * build, plannable INSTRUCTION issues → weekly plan items (source ISSUE), tracking batch meta in compliance.
 */
const api = '/api/v1';
type Res = {
  status: string;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  serverRecord?: Record<string, unknown> | null;
};
const AT = { lat: 19.9975, lng: 73.7898 };

describeDb('Phase 10 — field-work rules (§7.4)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let dayId = '';

  const send = (path: string, body: object, s: WebSession | Session, key = randomUUID()) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[], s: Session = field) =>
    (await send('/mobile/sync/push', { operations: ops, deviceTime: new Date().toISOString() }, s).expect(200)).body
      .data.results as Res[];
  const setPolicy = async (section: string, values: Record<string, unknown>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: { ...pd, [section]: { ...(pd[section] ?? {}), ...values } } as never,
        configVersion: { increment: 1 },
      },
    });
  };
  const visitAct = async (id: string, action: string, payload: Record<string, unknown>) => {
    const v = await h.owner.visit.findUniqueOrThrow({ where: { id } });
    return (
      await push([syncOp({ entity: 'visit', entityId: id, op: 'ACTION', action, baseVersion: v.version, payload })])
    )[0]!;
  };
  const startFieldWork = async () => {
    const d = await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: dayId } });
    return (
      await push([
        syncOp({
          entity: 'attendance',
          entityId: dayId,
          op: 'ACTION',
          action: 'start_field_work',
          baseVersion: d.version,
          payload: { ...AT, accuracyM: 12 },
        }),
      ])
    )[0]!;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10F');
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const [r] = await push([
      syncOp({
        entity: 'attendance',
        op: 'CREATE',
        payload: { date: A.today, checkInLat: AT.lat, checkInLng: AT.lng },
      }),
    ]);
    expect(r!.status).toBe('ACCEPTED');
    dayId = (
      await h.owner.attendanceDay.findFirstOrThrow({
        where: { tenantId: A.tenantId, userId: A.userId, deletedAt: null },
      })
    ).id;
  });
  afterAll(async () => {
    await h?.owner.appVersion.updateMany({ data: { deviceTimeRequiredFromBuild: null } });
    await h?.close();
  });

  it('start field work: refused while the policy step is off; policy field is data (default false)', async () => {
    const f = await h.owner.policyField.findUnique({ where: { path: 'attendance.startFieldWorkStep' } });
    expect(f).toMatchObject({ kind: 'bool', defaultValue: false });
    const r = await startFieldWork();
    expect(r).toMatchObject({
      status: 'REJECTED',
      error: { code: 'VALIDATION_FAILED', details: { issues: [{ path: 'action', code: 'NOT_ALLOWED' }] } },
    });
  });

  it('with the step on: visit before field work → BLOCKED FIELD_WORK_NOT_STARTED (liftable); after → visit goes through', async () => {
    await setPolicy('attendance', { startFieldWorkStep: true });
    await setPolicy('visit', { requireAttendance: true });
    const v0 = A.visitIds[0]!;
    // review H5: the queued operation recorded BEFORE the start is replayed unchanged (same operationId / clientTime)
    const before = await h.owner.visit.findUniqueOrThrow({ where: { id: v0 } });
    const queued = syncOp({
      entity: 'visit',
      entityId: v0,
      op: 'ACTION',
      action: 'check_in',
      baseVersion: before.version,
      payload: AT,
      // recorded now: after the check-in, before the start below
      clientTime: new Date().toISOString(),
    });
    const [blocked] = (await push([queued])) as [Res];
    expect(blocked.status).toBe('BLOCKED_BY_POLICY');
    expect(blocked.error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'FIELD_WORK_NOT_STARTED' } });
    expect(blocked.error!.details!.permanent).not.toBe(true);

    const s = await startFieldWork();
    expect(s.status).toBe('ACCEPTED');
    expect(s.serverRecord).toMatchObject({ id: dayId });
    expect(typeof s.serverRecord!.fieldWorkStartedAt).toBe('string');
    const ev = await h.owner.attendanceEvent.findFirst({ where: { tenantId: A.tenantId, kind: 'FIELD_WORK_STARTED' } });
    expect(ev).toMatchObject({ source: 'SYNC', actorUserId: A.userId });
    // once per day
    expect((await startFieldWork()).status).toBe('REJECTED');

    const [ok] = (await push([queued])) as [Res];
    expect(ok.status).toBe('ACCEPTED');
    // recorded before the start: accepted, flagged for review (never blocked forever)
    expect((await h.owner.visit.findUniqueOrThrow({ where: { id: v0 } })).flags).toContain('BEFORE_FIELD_WORK');

    // day detail (web) shows the event + the day field; the register shows the time
    const d = (await get(`/admin/attendance/days/${dayId}`, mgr).expect(200)).body.data as {
      day: { fieldWorkStartedAt: string | null };
      events: { kind: string }[];
    };
    expect(d.day.fieldWorkStartedAt).toEqual(expect.any(String));
    expect(d.events.map((e) => e.kind)).toContain('FIELD_WORK_STARTED');
    const reg = (await get(`/admin/attendance/register?from=${A.today}&to=${A.today}`, mgr).expect(200)).body.data as {
      userId: string;
      days: { fieldWorkStartedAt?: string | null }[];
    }[];
    const mine = reg.find((i) => i.userId === A.userId)!;
    expect(mine.days[0]!.fieldWorkStartedAt).toEqual(expect.any(String));
    await setPolicy('visit', { requireAttendance: false });
  });

  it('tracking: work window opens at FIELD_WORK_STARTED; batch meta stored and shown in compliance', async () => {
    await setPolicy('gps', {
      trackingDays: 'ALL_DAYS',
      trackingStart: '00:00',
      trackingEnd: '23:59',
      periodicMinutes: 5,
    });
    const cfg = (await get('/mobile/tracking/config', field).expect(200)).body.data as {
      consent: { disclosureVersion: string; policyHash: string };
    };
    await send(
      '/mobile/tracking/consent',
      { disclosureVersion: cfg.consent.disclosureVersion, policyHash: cfg.consent.policyHash },
      field,
    ).expect(200);
    // checked in 60 min ago, field work started 20 min ago: samples before field work are outside the window
    await h.owner.attendanceDay.update({
      where: { id: dayId },
      data: { checkInAt: new Date(Date.now() - 60 * 60_000), fieldWorkStartedAt: new Date(Date.now() - 20 * 60_000) },
    });
    const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    const batchId = randomUUID();
    const r = (
      await send(
        '/mobile/tracking/batches',
        {
          batchId,
          deviceTime: new Date().toISOString(),
          samples: [
            { recordedAt: ago(40), ...AT, accuracyM: 10 },
            { recordedAt: ago(10), ...AT, accuracyM: 10 },
            { recordedAt: ago(5), lat: AT.lat + 0.001, lng: AT.lng, accuracyM: 10 },
          ],
          meta: { droppedOnDevice: 7, provider: 'expo' },
        },
        field,
        batchId,
      ).expect(200)
    ).body.data as { stored: number; dropped: { outsideWorkWindow: number }; active: boolean };
    expect(r).toMatchObject({ stored: 2, dropped: { outsideWorkWindow: 1 }, active: true });
    const row = await h.owner.trackingBatchReceipt.findFirstOrThrow({ where: { tenantId: A.tenantId, batchId } });
    expect(row).toMatchObject({ received: 3, stored: 2, droppedOnDevice: 7, provider: 'expo', userId: A.userId });
    // unknown meta keys / providers are refused (strict)
    await send(
      '/mobile/tracking/batches',
      {
        batchId: randomUUID(),
        deviceTime: new Date().toISOString(),
        samples: [{ recordedAt: ago(1), ...AT, accuracyM: 10 }],
        meta: { provider: 'gps-x' },
      },
      field,
    ).expect(400);
    const c = (await get(`/admin/tracking/compliance?date=${A.today}`, admin).expect(200)).body.data as {
      userId: string;
      droppedOnDevice?: number;
      providers?: string[];
      expectedMinutes: number;
    }[];
    const me = c.find((i) => i.userId === A.userId)!;
    expect(me).toMatchObject({ droppedOnDevice: 7, providers: ['expo'] });
    // expected time counts from field-work start (~20 min), not check-in (~60 min)
    expect(me.expectedMinutes).toBeGreaterThanOrEqual(19);
    expect(me.expectedMinutes).toBeLessThanOrEqual(22);
    // web ask: the tracking timeline (web + phone mirror) carries attendance.fieldWorkStartedAt
    const started = (await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: dayId } })).fieldWorkStartedAt!;
    const tl = (await get(`/admin/tracking/timeline?userId=${A.userId}&date=${A.today}`, admin).expect(200)).body.data;
    expect(tl.attendance.fieldWorkStartedAt).toBe(started.toISOString());
    const mgrPhone = await login(h, A.code, '9876543211');
    const tlm = (await get(`/mobile/tracking/timeline?userId=${A.userId}&date=${A.today}`, mgrPhone).expect(200)).body
      .data;
    expect(tlm.attendance.fieldWorkStartedAt).toBe(started.toISOString());
    // review M7: the receipt carries the samples' span; a buffer of yesterday uploaded today counts for yesterday
    expect(row.firstSampleAt!.getTime()).toBeLessThan(row.lastSampleAt!.getTime());
    const yAt = new Date(Date.now() - 86_400_000);
    await h.owner.trackingBatchReceipt.create({
      data: {
        tenantId: A.tenantId,
        userId: A.userId,
        batchId: randomUUID(),
        received: 1,
        stored: 0,
        droppedOnDevice: 5,
        provider: 'expo',
        firstSampleAt: yAt,
        lastSampleAt: yAt,
      },
    });
    const drops = async (date: string) =>
      (
        (await get(`/admin/tracking/compliance?date=${date}`, admin).expect(200)).body.data as {
          userId: string;
          droppedOnDevice?: number;
        }[]
      ).find((i) => i.userId === A.userId)?.droppedOnDevice ?? 0;
    expect(await drops(A.today)).toBe(7);
    expect(await drops(new Date(yAt.getTime()).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }))).toBe(5);
  });

  it('deviceTime required from the platform build: newer build without it → 400 REQUIRED; older build accepted', async () => {
    await h.owner.appVersion.updateMany({ where: { platform: 'android' }, data: { deviceTimeRequiredFromBuild: 2 } });
    const body = { operations: [syncOp({ entity: 'attendance', op: 'ACTION', action: 'noop', payload: {} })] };
    const newer = { ...field.headers, ...ANDROID(2) };
    const r = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set({ ...newer, 'Idempotency-Key': randomUUID() })
      .send(body)
      .expect(400);
    expect(r.body.error).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(JSON.stringify(r.body.error.details)).toContain('"path":"deviceTime"');
    expect(JSON.stringify(r.body.error.details)).toContain('"code":"REQUIRED"');
    // with deviceTime: processed (per-operation result)
    await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set({ ...newer, 'Idempotency-Key': randomUUID() })
      .send({ ...body, deviceTime: new Date().toISOString() })
      .expect(200);
    // build 1 (older) keeps the NO_DEVICE_TIME path
    await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
      .send(body)
      .expect(200);
    await h.owner.appVersion.updateMany({ data: { deviceTimeRequiredFromBuild: null } });
  });

  it('plannable INSTRUCTION issue with a customer → weekly plan item source ISSUE; linked to the visit on completion', async () => {
    const type = await h.owner.masterValue.findFirstOrThrow({
      where: { tenantId: A.tenantId, code: 'INSTRUCTION', list: { key: 'issue_type' } },
    });
    expect(type.metadata).toMatchObject({ plannable: true });
    // an open visit of the field user (not the one used above); its customer gets the instruction
    const visit = await h.owner.visit.findUniqueOrThrow({ where: { id: A.visitIds.at(-1)! } });
    const cust = visit.customerId;
    const issue = (
      await send(
        '/admin/issues',
        { title: 'Check the display', typeCode: 'INSTRUCTION', toUserId: A.userId, customerId: cust },
        mgr,
      ).expect(200)
    ).body.data as { id: string };
    // a non-plannable type does not feed generation
    await send(
      '/admin/issues',
      { title: 'Route blocked', typeCode: 'ROUTE_ISSUE', toUserId: A.userId, customerId: A.customerIds[1] },
      mgr,
    ).expect(200);
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: {
          beat: { approvalRequired: false },
          visit: { requireAttendance: false, photoRequired: false, minDurationMin: 0 },
        },
        configVersion: { increment: 1 },
      },
    });
    const plan = (
      await send(
        '/admin/plans',
        { kind: 'WEEK', date: A.today, ownerUserId: A.userId, title: 'Issue week', items: [] },
        mgr,
      ).expect(200)
    ).body.data as { id: string; version: number };
    await send(`/admin/plans/${plan.id}/generate`, { version: plan.version }, mgr).expect(200);
    const items = await h.owner.planItem.findMany({ where: { planId: plan.id, source: 'ISSUE', deletedAt: null } });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ customerId: cust, originIssueId: issue.id, itemType: 'VISIT' });
    // the API shows the link
    const detail = (await get(`/admin/plans/${plan.id}`, mgr).expect(200)).body.data as {
      items: { id: string; source: string; originIssueId?: string | null }[];
    };
    expect(detail.items.find((i) => i.id === items[0]!.id)).toMatchObject({ source: 'ISSUE', originIssueId: issue.id });
    // regenerating does not add it twice
    const p2 = await h.owner.plan.findUniqueOrThrow({ where: { id: plan.id } });
    await send(`/admin/plans/${plan.id}/generate`, { version: p2.version }, mgr).expect(200);
    expect(await h.owner.planItem.count({ where: { planId: plan.id, source: 'ISSUE', deletedAt: null } })).toBe(1);

    // a completed visit of the issue's owner at that customer closes its visit step (review H3 / L3; the full plan
    // chain — daily copy, carry-forward, reschedule, reassign — is in phase10-issue-chain.int-spec.ts)
    await setPolicy('attendance', { startFieldWorkStep: false });
    const cu = await h.owner.customer.findUniqueOrThrow({ where: { id: cust } });
    const c = { lat: Number(cu.lat), lng: Number(cu.lng) };
    expect((await visitAct(visit.id, 'check_in', c)).status).toBe('ACCEPTED');
    const done = await visitAct(visit.id, 'complete', { outcome: 'ORDER' });
    expect(done.status).toBe('ACCEPTED');
    const after = await h.owner.issue.findUniqueOrThrow({ where: { id: issue.id } });
    expect(after.visitId).toBe(visit.id);
    expect(await h.owner.issueComment.count({ where: { issueId: issue.id, kind: 'VISIT_COMPLETED' } })).toBe(1);
  });

  it('review M2: a day open across midnight still needs the start; corrected / past checked-out days open at check-in', async () => {
    await setPolicy('attendance', { startFieldWorkStep: true });
    await setPolicy('visit', { requireAttendance: true });
    const yesterday = new Date(Date.now() - 86_400_000);
    const yDay = (await h.owner.attendanceDay.findUniqueOrThrow({ where: { id: dayId } })).date;
    const prevDate = new Date(yDay.getTime() - 86_400_000);
    // today's day out of the way; yesterday's day still open (checked in before midnight, never checked out)
    await h.owner.attendanceDay.update({ where: { id: dayId }, data: { deletedAt: new Date() } });
    const overnight = await h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId: A.userId,
        date: prevDate,
        checkInAt: new Date(Date.now() - 2 * 3_600_000),
        statusCode: 'PRESENT',
        statusCodes: ['PRESENT'],
      },
    });
    try {
      const v1 = A.visitIds[1]!;
      const queued = syncOp({
        entity: 'visit',
        entityId: v1,
        op: 'ACTION',
        action: 'check_in',
        baseVersion: (await h.owner.visit.findUniqueOrThrow({ where: { id: v1 } })).version,
        payload: AT,
        // clearly before the start below: the phone's clock is corrected by the time a request takes
        clientTime: new Date(Date.now() - 60_000).toISOString(),
      });
      const [b] = (await push([queued])) as [Res];
      expect(b.error).toMatchObject({ details: { reason: 'FIELD_WORK_NOT_STARTED', dayId: overnight.id } });
      // the person starts field work after midnight on the open day → the same queued operation goes through
      const st = (
        await push([
          syncOp({
            entity: 'attendance',
            entityId: overnight.id,
            op: 'ACTION',
            action: 'start_field_work',
            baseVersion: overnight.version,
            payload: { ...AT, accuracyM: 12 },
          }),
        ])
      )[0]!;
      expect(st.status).toBe('ACCEPTED');
      const [ok] = (await push([queued])) as [Res];
      expect(ok, JSON.stringify(ok.error)).toMatchObject({ status: 'ACCEPTED' });
      expect((await h.owner.visit.findUniqueOrThrow({ where: { id: v1 } })).flags).toContain('BEFORE_FIELD_WORK');

      // a day made by an approved correction (no start can be recorded for it) opens at its check-in
      await h.owner.attendanceDay.update({ where: { id: overnight.id }, data: { deletedAt: new Date() } });
      const corrected = await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: A.userId,
          date: yDay,
          checkInAt: new Date(Date.now() - 3_600_000),
          source: 'CORRECTION',
          flags: ['CORRECTED'],
          statusCode: 'PRESENT',
          statusCodes: ['PRESENT'],
        },
      });
      const v2 = A.visitIds[2]!;
      expect(await visitAct(v2, 'check_in', AT)).toMatchObject({ status: 'ACCEPTED' });
      await h.owner.attendanceDay.update({ where: { id: corrected.id }, data: { deletedAt: new Date() } });

      // a past day checked out without a start: coverage expects its check-in → check-out time (not 0)
      const past = await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: A.userId,
          date: prevDate,
          checkInAt: new Date(yesterday.getTime() - 60 * 60_000),
          checkOutAt: yesterday,
          statusCode: 'PRESENT',
          statusCodes: ['PRESENT'],
        },
      });
      const prev = prevDate.toISOString().slice(0, 10);
      const c = (await get(`/admin/tracking/compliance?date=${prev}`, admin).expect(200)).body.data as {
        userId: string;
        expectedMinutes: number;
      }[];
      expect(c.find((i) => i.userId === A.userId)?.expectedMinutes ?? 0).toBeGreaterThan(0);
      await h.owner.attendanceDay.update({ where: { id: past.id }, data: { deletedAt: new Date() } });
    } finally {
      await h.owner.attendanceDay.update({ where: { id: dayId }, data: { deletedAt: null } });
      await setPolicy('attendance', { startFieldWorkStep: false });
      await setPolicy('visit', { requireAttendance: false });
    }
  });

  it('simulator H8 (§11.8): check-in without a position follows outOfRadiusAction — never silent, old builds never lose work', async () => {
    // the interim policy field is withdrawn: the rule is visit.outOfRadiusAction
    expect(await h.owner.policyField.findUnique({ where: { path: 'visit.noLocationAction' } })).toBeNull();
    const v = A.visitIds[3]!;
    const initial = await h.owner.visit.findUniqueOrThrow({ where: { id: v } });
    const reset = () =>
      h.owner.visit.update({
        where: { id: v },
        data: {
          status: initial.status,
          checkInAt: null,
          radiusResult: null,
          noFixReason: null,
          flags: [],
          version: { increment: 1 },
        },
      });
    await setPolicy('visit', { requireAttendance: false, outOfRadiusAction: 'BLOCK' });
    try {
      // BLOCK + noFixReason (a new build that blocks on the phone too): refused for good, reason NO_FIX + radiusM
      const refused = await visitAct(v, 'check_in', { noFixReason: 'PERMISSION_DENIED' });
      expect(refused).toMatchObject({
        status: 'REJECTED',
        error: { code: 'FORBIDDEN', details: { reason: 'NO_FIX', permanent: true, noFixReason: 'PERMISSION_DENIED' } },
      });
      expect(refused.error!.details!.radiusM).toEqual(expect.any(Number));
      // an unknown reason value is a validation error, not a silent pass
      expect((await visitAct(v, 'check_in', { noFixReason: 'NOPE' })).status).toBe('REJECTED');
      // BLOCK without the field (an older build, maybe an offline visit made hours ago): accepted, flagged for review
      const old = await visitAct(v, 'check_in', {});
      expect(old, JSON.stringify(old.error)).toMatchObject({ status: 'ACCEPTED' });
      let row = await h.owner.visit.findUniqueOrThrow({ where: { id: v } });
      expect(row.flags).toContain('NO_FIX');
      expect(row).toMatchObject({ radiusResult: 'NO_FIX', noFixReason: null });
      expect(old.serverRecord).toMatchObject({ radiusResult: 'NO_FIX', noFixReason: null });
      // visible in visit monitoring (flag filter + the row)
      const mon = (await get(`/admin/visits?date=${A.today}&flag=NO_FIX`, admin).expect(200)).body.data as {
        id: string;
        noFixReason: string | null;
      }[];
      expect(mon.map((r) => r.id)).toContain(v);
      // FLAG + reason: accepted, flag NO_FIX, the reason kept and shown
      await reset();
      await setPolicy('visit', { outOfRadiusAction: 'FLAG' });
      const ok = await visitAct(v, 'check_in', { noFixReason: 'UNAVAILABLE', accuracyM: null });
      expect(ok, JSON.stringify(ok.error)).toMatchObject({
        status: 'ACCEPTED',
        serverRecord: { noFixReason: 'UNAVAILABLE' },
      });
      row = await h.owner.visit.findUniqueOrThrow({ where: { id: v } });
      expect(row.flags).toContain('NO_FIX');
      expect(row.noFixReason).toBe('UNAVAILABLE');
      const detail = (await get(`/admin/visits/${v}`, admin).expect(200)).body.data;
      expect(detail).toMatchObject({ noFixReason: 'UNAVAILABLE', radiusResult: 'NO_FIX' });
      expect(detail.flags).toContain('NO_FIX');
      // completed without a location: the check-out time is still recorded (manager day showed "Out —")
      await setPolicy('visit', {
        photoRequired: false,
        evidenceMissingAction: 'FLAG',
        shortDurationAction: 'FLAG',
        minDurationMin: 0,
      });
      const done = await visitAct(v, 'complete', { outcome: null });
      expect(done, JSON.stringify(done.error)).toMatchObject({ status: 'ACCEPTED' });
      expect((await h.owner.visit.findUniqueOrThrow({ where: { id: v } })).checkOutAt).toBeInstanceOf(Date);
    } finally {
      await setPolicy('visit', { outOfRadiusAction: 'FLAG' });
    }
  });
});
