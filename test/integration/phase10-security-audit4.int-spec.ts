import { randomUUID } from 'node:crypto';
import { addDays, dayToDate, startOfDayIn } from '../../src/common/dates.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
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
import { weeklyOffAfter } from '../support/weekly-off.js';

/**
 * Phase 10 merge gate (docs/generated/PHASE10_SECURITY_AUDIT3.md, "After audit 3"): check-in in place on an existing row
 * id, worked days rewritten by leave decisions, the day lock, stops of a plan in its approval, withdrawn forms.
 * Phase 11: its two expected failures (L1, L2) are plain tests since the fixes.
 */
const api = '/api/v1';
const near = { checkInLat: 19.9976, checkInLng: 73.7899 };
type S = { headers: Record<string, string> };
type Res = {
  status: string;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};

describeDb('Phase 10 security audit 4 (merge gate)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mate: Session;
  let mateId = '';
  let fieldB: Session;
  let admin: WebSession;
  let adminB: WebSession;
  let mgr: WebSession;
  let stranger: WebSession; // a manager role with TEAM scope and nobody below
  let strangerId = '';

  const post = (path: string, s: S, body: object = {}) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (s: Session, op: Record<string, unknown>) => {
    const r = await post('/mobile/sync/push', s, { operations: [op], deviceTime: new Date().toISOString() });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.results[0] as Res;
  };
  const checkIn = (entityId: string, date = A.today, extra: object = {}) =>
    syncOp({
      entity: 'attendance',
      op: 'CREATE',
      entityId,
      payload: { date, ...near, ...extra },
      clientTime: new Date(Math.max(Date.now() - 1000, startOfDayIn(A.today, 'Asia/Kolkata').getTime())).toISOString(),
    });
  const dayRow = async (tenantId: string, userId: string, over: Record<string, unknown> = {}) =>
    (
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId,
          userId,
          date: dayToDate(A.today),
          source: 'LEAVE',
          statusCode: 'LEAVE',
          statusCodes: ['LEAVE'],
          ...over,
        } as never,
      })
    ).id;
  const row = (id: string) => h.owner.attendanceDay.findUniqueOrThrow({ where: { id } });
  const person = async (mobile: string, name: string, roleKey: string, under: string | null) => {
    const id = (
      await h.owner.user.create({
        data: {
          tenantId: A.tenantId,
          employeeCode: `G-${randomUUID().slice(0, 6)}`,
          name,
          mobile,
          status: 'ACTIVE',
          reportsToUserId: under,
          locationDisclosureAcceptedAt: new Date(),
          locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
        },
      })
    ).id;
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: roleKey } });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: id, roleId: role.id } });
    return id;
  };
  const clear = (userId: string) => h.owner.attendanceDay.deleteMany({ where: { userId, date: dayToDate(A.today) } });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'G4A');
    // a leave is asked for today: a working day on every weekday the suite runs
    await weeklyOffAfter(h, A.tenantId, A.today);
    B = await seedTestTenant(h, 'G4B');
    mateId = await person('9876500078', 'Mate', 'FIELD_EMPLOYEE', A.managerId);
    for (const a of await h.owner.nodeUserAssignment.findMany({ where: { userId: A.userId, effectiveTo: null } }))
      await h.owner.nodeUserAssignment.create({
        data: {
          tenantId: A.tenantId,
          treeKey: a.treeKey,
          nodeId: a.nodeId,
          userId: mateId,
          roleId: a.roleId,
          isPrimary: a.isPrimary,
          effectiveFrom: a.effectiveFrom,
        },
      });
    const mgrRole = await h.owner.userRole.findFirstOrThrow({
      where: { userId: A.managerId },
      select: { roleId: true },
    });
    const key = (await h.owner.role.findUniqueOrThrow({ where: { id: mgrRole.roleId } })).key;
    strangerId = await person('9876500079', 'Stranger manager', key, null);
    const planner = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'SELF_PLANNER_G4',
        name: 'Self planner',
        permissionKeys: ['plan.own.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.userId, roleId: planner.id } });
    field = await login(h, A.code);
    mate = await login(h, A.code, '9876500078');
    fieldB = await login(h, B.code);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    stranger = await webOtpLogin(h, A.code, '9876500079');
  });
  afterAll(async () => h?.close());

  describe('check-in in place on an existing row id', () => {
    it('safe: no id of another person, organization, date or a removed row is taken over, read or told apart', async () => {
      await clear(A.userId);
      const yesterday = new Date(dayToDate(A.today).getTime() - 86_400_000);
      const victims = {
        mateLeave: await dayRow(A.tenantId, mateId),
        mateRemoved: await dayRow(A.tenantId, mateId, { source: 'JOB', deletedAt: new Date() }),
        otherOrgLeave: await dayRow(B.tenantId, B.userId),
        otherOrgRemoved: await dayRow(B.tenantId, B.userId, { source: 'JOB', deletedAt: new Date() }),
        ownOtherDate: await dayRow(A.tenantId, A.userId, { date: yesterday }),
      };
      for (const [k, id] of Object.entries(victims)) {
        const before = JSON.stringify(await row(id));
        const files = await h.owner.fileMetadata.count({ where: { parentId: id } });
        const r = await push(field, checkIn(id, A.today, { selfieFileId: randomUUID() }));
        // one answer for all of them: the code and the sentence, no details, no record
        expect(r.status, k).toBe('REJECTED');
        expect(r.error, k).toEqual({ code: 'DUPLICATE', message: 'Record already exists' });
        expect(r.serverRecord, k).toBeUndefined();
        expect(JSON.stringify(await row(id)), k).toBe(before);
        expect(await h.owner.fileMetadata.count({ where: { parentId: id } }), k).toBe(files);
        expect(await h.owner.attendanceEvent.count({ where: { dayId: id } }), k).toBe(0);
        expect(await h.owner.auditLog.count({ where: { entityId: id } }), k).toBe(0);
      }
      // and nothing was created for the attacker
      expect(await h.owner.attendanceDay.count({ where: { userId: A.userId, date: dayToDate(A.today) } })).toBe(0);
      for (const t of [mateId, B.userId]) await clear(t);
      await h.owner.attendanceDay.delete({ where: { id: victims.ownOtherDate } });
    });

    // L1 (low, fixed in Phase 11): the id clash is answered after the payload checks, like any other id
    it('SEC10-4 L1: a payload that is refused anyway does not tell a colleague’s row id from an unknown one', async () => {
      const id = await dayRow(A.tenantId, mateId);
      const bad = { workTypeCode: 'NO_SUCH_TYPE' };
      const known = await push(field, checkIn(id, A.today, bad));
      const unknown = await push(field, checkIn(randomUUID(), A.today, bad));
      await clear(mateId);
      expect(known.error?.code).toBe(unknown.error?.code);
    });

    // Phase 11 review of B0 (#1): the selfie checks come before the id clash too
    it('SEC10-4 L1: the sender’s own selfie of another day, or no selfie where one is required, answers a colleague’s row id like an unknown one', async () => {
      const tenant = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
      const pd = (tenant.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
      const setSelfie = (action: 'BLOCK' | 'FLAG') =>
        h.owner.tenant.update({
          where: { id: A.tenantId },
          data: {
            policyDefaults: {
              ...pd,
              attendance: { ...(pd.attendance ?? {}), selfieRequired: true, selfieMissingAction: action },
            } as never,
          },
        });
      const same = (a: Res, b: Res) => {
        expect(a.status).toBe('REJECTED');
        expect(b.status).toBe('REJECTED');
        expect({ code: a.error?.code, details: a.error?.details }).toEqual({
          code: b.error?.code,
          details: b.error?.details,
        });
      };
      const selfie = async (parentId: string | null) =>
        (
          await h.owner.fileMetadata.create({
            data: {
              id: randomUUID(),
              tenantId: A.tenantId,
              purpose: 'ATTENDANCE_SELFIE',
              ownerUserId: A.userId,
              parentType: parentId ? 'attendance_day' : null,
              parentId,
              storageKey: `t/${A.tenantId}/selfie/${randomUUID()}`,
              status: 'READY',
            },
          })
        ).id;
      try {
        await setSelfie('BLOCK');
        // a) the sender's own selfie, already attached to their check-in of another day
        const otherDay = await dayRow(A.tenantId, A.userId, { date: dayToDate(addDays(A.today, -3)) });
        const used = await selfie(otherDay);
        const mateRow = await dayRow(A.tenantId, mateId);
        const a1 = await push(field, checkIn(mateRow, A.today, { selfieFileId: used }));
        const a2 = await push(field, checkIn(randomUUID(), A.today, { selfieFileId: used }));
        same(a1, a2);
        expect(a1.error?.code).toBe('CONFLICT');
        // b) no selfie although the policy requires one
        const b1 = await push(field, checkIn(mateRow, A.today));
        const b2 = await push(field, checkIn(randomUUID(), A.today));
        same(b1, b2);
        expect(b1.error?.code).toBe('EVIDENCE_REQUIRED');
        // c) a valid payload with a colleague's row id is still DUPLICATE, and the fresh selfie stays unattached
        const fresh = await selfie(null);
        const c1 = await push(field, checkIn(mateRow, A.today, { selfieFileId: fresh }));
        expect(c1).toMatchObject({ status: 'REJECTED', error: { code: 'DUPLICATE' } });
        expect(c1.error?.details ?? {}).toEqual({});
        expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: fresh } })).toMatchObject({
          parentType: null,
          parentId: null,
        });
        expect((await row(mateRow)).userId).toBe(mateId);
        await h.owner.fileMetadata.deleteMany({ where: { id: { in: [used, fresh] } } });
        await h.owner.attendanceDay.delete({ where: { id: otherDay } });
      } finally {
        await h.owner.tenant.update({ where: { id: A.tenantId }, data: { policyDefaults: pd as never } });
        await clear(mateId);
        await clear(A.userId);
      }
    });

    it('safe: refusal details name only the person’s own day; the date is never put into SQL as text', async () => {
      await clear(A.userId);
      const mine = await dayRow(A.tenantId, A.userId, { source: 'CORRECTION', statusCode: 'PRESENT' });
      const r = await push(field, checkIn(randomUUID()));
      expect(r.error?.details).toEqual({ reason: 'MARKED_BY_CORRECTION', date: A.today, dayId: mine });
      const bad = await push(field, checkIn(randomUUID(), `${A.today}'); DELETE FROM attendance_days; --`));
      expect(bad.error?.code).toBe('VALIDATION_FAILED');
      await clear(A.userId);
    });

    it('safe: the same placeholder checked in twice at once (its id and a new id) gives one worked day', async () => {
      await clear(A.userId);
      const id = await dayRow(A.tenantId, A.userId);
      const rs = await Promise.all([push(field, checkIn(id)), push(field, checkIn(randomUUID()))]);
      expect(rs.map((r) => r.status).sort()).toEqual(['ACCEPTED', 'REJECTED']);
      const live = await h.owner.attendanceDay.findMany({
        where: { userId: A.userId, date: dayToDate(A.today), deletedAt: null },
      });
      expect(live).toHaveLength(1);
      expect(live[0]!.checkInAt).not.toBeNull();
      const audit = await h.owner.auditLog.findMany({
        where: { action: 'attendance.check_in', entityId: live[0]!.id },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ tenantId: A.tenantId, actorUserId: A.userId });
      await clear(A.userId);
    });

    it('safe: a held day lock of one person blocks neither a colleague nor another organization', async () => {
      await clear(mateId);
      await h.owner.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attendance-day:${A.userId}:${A.today}`}, 0))`;
          expect((await push(mate, checkIn(randomUUID()))).status).toBe('ACCEPTED');
          expect((await push(fieldB, checkIn(randomUUID()))).status).toBe('ACCEPTED');
        },
        { timeout: 20_000 },
      );
      await clear(mateId);
    });
  });

  describe('leave decided after the work', () => {
    it('safe: only the approver in scope rewrites a worked day; everyone else is refused and nothing changes', async () => {
      await clear(mateId);
      const adj = await post('/admin/leave/balances/adjust', admin, {
        userId: mateId,
        typeCode: 'CASUAL',
        year: Number(A.today.slice(0, 4)),
        delta: 5,
        reason: 'Opening',
      });
      expect(adj.status, JSON.stringify(adj.body)).toBe(200);
      const ci = await push(mate, checkIn(randomUUID()));
      expect(ci.status).toBe('ACCEPTED');
      const dayId = ci.serverRecord!.id as string;
      const lr = await post('/mobile/leave/requests', mate, {
        typeCode: 'CASUAL',
        fromDate: A.today,
        toDate: A.today,
        reason: 'x',
      });
      expect(lr.status, JSON.stringify(lr.body)).toBe(200);
      const leaveId = lr.body.data.id as string;
      const before = JSON.stringify(await row(dayId));
      const lv = await h.owner.leaveRequest.findUniqueOrThrow({ where: { id: leaveId } });
      const rq = lv.approvalRequestId
        ? await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: lv.approvalRequestId } })
        : null;
      const tryAll = async (s: S) => {
        const out = [
          await post(`/admin/leave/requests/${leaveId}/decision`, s, { decision: 'APPROVE', version: lv.version }),
          await post(`/admin/leave/requests/${leaveId}/cancel`, s, { version: lv.version, comment: 'x' }),
        ];
        if (rq)
          out.push(
            await post(`/approvals/requests/${rq.id}/actions`, s, {
              action: 'APPROVE',
              version: rq.version,
              operationId: randomUUID(),
            }),
          );
        return out.map((r) => r.status);
      };
      for (const s of [field, fieldB, adminB, stranger, mate])
        for (const st of await tryAll(s)) expect([401, 403, 404, 409]).toContain(st);
      expect(JSON.stringify(await row(dayId))).toBe(before);
      // counted in this spec's organizations A and B (other spec files of a full run write such rows too); a refused
      // attempt from B writes nothing in B either
      const inAB = { action: 'attendance.leave_recomputed', tenantId: { in: [A.tenantId, B.tenantId] } };
      expect(await h.owner.auditLog.count({ where: inAB })).toBe(0);
      const ok = rq
        ? await post(`/approvals/requests/${rq.id}/actions`, mgr, {
            action: 'APPROVE',
            version: rq.version,
            operationId: randomUUID(),
          })
        : await post(`/admin/leave/requests/${leaveId}/decision`, mgr, { decision: 'APPROVE', version: lv.version });
      expect([200, 201], JSON.stringify(ok.body)).toContain(ok.status);
      const after = await row(dayId);
      expect(after.leaveTypeCode).toBe('CASUAL');
      expect(after.checkInAt?.toISOString()).toBe((JSON.parse(before) as { checkInAt: string }).checkInAt);
      const audits = await h.owner.auditLog.findMany({ where: inAB });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ tenantId: A.tenantId, entityId: dayId, actorUserId: A.managerId });
      expect(await h.owner.attendanceEvent.findFirst({ where: { dayId, kind: 'LEAVE_APPLIED' } })).toMatchObject({
        tenantId: A.tenantId,
        actorUserId: A.managerId,
      });
    });
  });

  describe('stops of a plan in its approval', () => {
    // L2 (low, fixed in Phase 11): after the decision the plan's stops are shown only while its owner is in the reader's scope
    it('SEC10-4 L2: an approver whose request is decided does not read the plan’s later stops when the person left their team', async () => {
      const day = (await get('/mobile/plans', field).expect(200)).body.data.ownDay.firstDay as string;
      const r = await post('/mobile/plans/day', field, {
        date: day,
        submit: true,
        items: [{ customerId: A.customerIds[0], sequence: 1 }],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const requestId = r.body.data.approvalRequestId as string;
      const planId = r.body.data.id as string;
      expect(requestId).toBeTruthy();
      for (const s of [mate, fieldB, adminB, stranger])
        expect([403, 404]).toContain((await get(`/approvals/requests/${requestId}`, s)).status);
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
      const d = await post(`/approvals/requests/${requestId}/actions`, mgr, {
        action: 'APPROVE',
        version: rq.version,
        operationId: randomUUID(),
      });
      expect(d.status, JSON.stringify(d.body)).toBe(201);
      // Phase 11 review of B0 (#2): the decided approver who still has the person in scope reads the stops
      const decided = (await get(`/approvals/requests/${requestId}`, mgr).expect(200)).body.data;
      expect((decided.planStops as { customerId: string }[]).map((x) => x.customerId)).toEqual([A.customerIds[0]]);
      // the person moves to another manager; the plan gets another customer afterwards
      const placed = await h.owner.nodeUserAssignment.findMany({ where: { userId: A.userId, effectiveTo: null } });
      await h.owner.nodeUserAssignment.deleteMany({ where: { id: { in: placed.map((p) => p.id) } } });
      await h.owner.user.update({ where: { id: A.userId }, data: { reportsToUserId: strangerId } });
      await h.owner.planItem.updateMany({ where: { planId }, data: { customerId: A.customerIds[1]! } });
      const gone = await get(`/admin/plans/${planId}`, mgr);
      const seen = await get(`/approvals/requests/${requestId}`, mgr);
      expect([403, 404], 'the manager no longer sees the plan itself').toContain(gone.status);
      const stops = (seen.body.data?.planStops ?? []) as { customerId: string }[];
      expect(stops.map((x) => x.customerId)).not.toContain(A.customerIds[1]);
      expect(seen.status, JSON.stringify(seen.body)).toBe(200);
      expect(seen.body.data.planStops).toBeNull();
      // review of B0 (#2): only the owner skips the scope check — a requester who submitted for the person (requester ≠
      // owner) reads no stops either once the person left their scope
      await h.owner.approvalRequest.update({ where: { id: requestId }, data: { requesterUserId: A.managerId } });
      try {
        const asRequester = await get(`/approvals/requests/${requestId}`, mgr);
        expect(asRequester.status, JSON.stringify(asRequester.body)).toBe(200);
        expect(asRequester.body.data.requester.id).toBe(A.managerId);
        expect(asRequester.body.data.planStops).toBeNull();
      } finally {
        await h.owner.approvalRequest.update({ where: { id: requestId }, data: { requesterUserId: A.userId } });
      }
      // Phase 11: the person themselves still reads their plan's stops as they are now
      const own = (await get(`/approvals/requests/${requestId}`, field).expect(200)).body.data;
      expect((own.planStops as { customerId: string }[]).map((x) => x.customerId)).toEqual([A.customerIds[1]]);
    });
  });

  describe('forms', () => {
    it('safe: a deactivated form answers a colleague exactly like a missing one, with and without a version', async () => {
      const L = (en: string) => ({ en });
      await post('/admin/studio/forms', admin, {
        key: 'g4_form',
        labels: L('G4'),
        purpose: 'visit',
        schema: { schemaVersion: 1, fields: [{ key: 'note', type: 'text', labels: L('Note') }] },
        reason: 't',
      }).expect(201);
      await post('/admin/studio/forms/g4_form/publish', admin, { version: 1, reason: 'go' }).expect(201);
      const f = (await get('/admin/studio/forms/g4_form', admin).expect(200)).body.data;
      await post('/admin/studio/forms/g4_form/deactivate', admin, { version: f.version, reason: 'x' }).expect(201);
      for (const q of ['', '?version=1', '?version=99'])
        for (const [base, s] of [
          ['/mobile/work-forms', mate],
          ['/forms', admin],
          ['/forms', adminB],
        ] as [string, S][]) {
          const path = (k: string) => (base === '/forms' ? `/forms/${k}/published${q}` : `${base}/${k}${q}`);
          const [a, b] = [await get(path('g4_form'), s), await get(path('no_such_form'), s)];
          expect(a.status, path('g4_form')).toBe(404);
          expect(a.body.error.details).toEqual(b.body.error.details);
          expect(a.body.error.message).toBe(b.body.error.message);
        }
    });
  });
});
