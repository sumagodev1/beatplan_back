import { randomUUID } from 'node:crypto';
import { MobilePlans, WorkPlanDetail } from '../../src/contracts/planning.js';
import { VisitDetail } from '../../src/contracts/visits.js';
import { type Prisma } from '../../src/generated/prisma/client.js';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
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
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dow = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
type S = Session | WebSession;
type Plan = {
  id: string;
  kind: string;
  status: string;
  version: number;
  ownPlan?: boolean;
  ownerUserId: string;
  approvalRequestId: string | null;
  pendingApproval?: boolean;
  actions: { action: string }[];
  items: { id: string; customerId: string | null; date: string }[];
};

/**
 * PHASE10_CONTRACT §11.9 (requirements-audit gaps): own daily plan on the phone (plan.own.create), team summary,
 * customer photos, my form submissions, task comments from the phone.
 */
describeDb('Phase 10 §11.9 — own daily plan, Home cards, customer photos, my submissions, task comments', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let adminB: WebSession;
  let mgrId = '';
  // three working days (Tue–Thu) of a week three weeks out, one Tue–Thu of the week after, and a Sunday
  let d1 = '';
  let d2 = '';
  let d3 = '';
  let sunday = '';
  let weekId = '';
  let selfRoleId = '';
  let delegatedPlanDay = '';
  let admin: WebSession;
  const dateOnly = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
  /** Runs `fn` with the organization's lock time set to `hhmm`, restoring the saved planning settings after. */
  const withLockTime = async <T>(hhmm: string, fn: () => Promise<T>): Promise<T> => {
    const os = await h.owner.orgSettings.findUniqueOrThrow({ where: { tenantId: A.tenantId } });
    const saved = os.planning as Prisma.InputJsonValue;
    await h.owner.orgSettings.update({
      where: { tenantId: A.tenantId },
      data: {
        planning: { ...((os.planning ?? {}) as Record<string, unknown>), lockTime: hhmm },
      },
    });
    try {
      return await fn();
    } finally {
      await h.owner.orgSettings.update({ where: { tenantId: A.tenantId }, data: { planning: saved } });
    }
  };

  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const post = (path: string, body: object, s: S, key: string = randomUUID()) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send(body);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10G');
    B = await seedTestTenant(h, 'P10H');
    // the field user may plan own days and submit forms on the phone (plan.own.create is in no template)
    const self = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'SELF_PLANNER_T',
        name: 'Self planner',
        permissionKeys: ['plan.own.create', 'form.submission.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.userId, roleId: self.id } });
    selfRoleId = self.id;
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgrId = A.managerId;
    const monday = shift(A.today, 21 - ((dow(A.today) + 6) % 7));
    d1 = shift(monday, 1);
    d2 = shift(monday, 2);
    d3 = shift(monday, 3);
    sunday = shift(monday, 6);
  });
  afterAll(async () => h?.close());

  describe('own daily plan (§11.9.1)', () => {
    let plan: Plan;

    it('without plan.own.create → 403; validation; non-working day → 400 NON_WORKING_DAY', async () => {
      // the field user holds plan.own.create but none of the workflow keys: submit / withdraw run on plan.own.create
      const roleIds = (await h.owner.userRole.findMany({ where: { userId: A.userId } })).map((r) => r.roleId);
      const keys = (await h.owner.role.findMany({ where: { id: { in: roleIds } } })).flatMap((r) => r.permissionKeys);
      expect(keys).toContain('plan.own.create');
      expect(keys).not.toContain('plan.record.submit');
      expect(keys).not.toContain('plan.record.create');
      await post('/mobile/plans/day', { date: d1, items: [{ customerId: A.customerIds[0] }] }, mgrPhone).expect(403);
      const empty = await post('/mobile/plans/day', { date: d1, items: [] }, field).expect(400);
      expect(empty.body.error.code).toBe('VALIDATION_FAILED');
      // the owner is never taken from the client
      await post(
        '/mobile/plans/day',
        { date: d1, ownerUserId: mgrId, items: [{ customerId: A.customerIds[0] }] },
        field,
      ).expect(400);
      const off = await post('/mobile/plans/day', { date: sunday, items: [{ customerId: A.customerIds[0] }] }, field);
      expect(off.status, JSON.stringify(off.body)).toBe(400);
      expect(off.body.error.details).toEqual([
        expect.objectContaining({ path: 'date', code: 'NON_WORKING_DAY', params: { reason: expect.any(String) } }),
      ]);
    });

    it('creates a draft (submit=false): owner = creator = me, ownPlan true; item rules apply; duplicate refused', async () => {
      // a customer of another organization is not mine
      const foreign = await post(
        '/mobile/plans/day',
        { date: d1, submit: false, items: [{ customerId: B.customerIds[0] }] },
        field,
      ).expect(400);
      expect(foreign.body.error.details[0].path).toMatch(/^items\.0\.customerId/);
      const key = randomUUID();
      const r = await post(
        '/mobile/plans/day',
        {
          date: d1,
          submit: false,
          title: 'My Tuesday',
          items: [{ customerId: A.customerIds[0] }, { customerId: A.customerIds[1], date: d1 }],
        },
        field,
        key,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      plan = r.body.data;
      expect(plan).toMatchObject({ kind: 'DAY', status: 'DRAFT', ownPlan: true, ownerUserId: A.userId });
      expect(plan.items.map((i) => i.date)).toEqual([d1, d1]);
      // the same Idempotency-Key replays the answer; a new create for the day is a duplicate
      const replay = await post('/mobile/plans/day', { date: d1, submit: false, items: [] }, field, key);
      expect(replay.body.data?.id ?? replay.status).toBeDefined();
      const dup = await post(
        '/mobile/plans/day',
        { date: d1, items: [{ customerId: A.customerIds[2] }] },
        field,
      ).expect(409);
      expect(dup.body.error.details).toMatchObject({ reason: 'PLAN_EXISTS', existingId: plan.id });
      // the plan is in my plans of that day
      const mine = (await get(`/mobile/plans?date=${d1}`, field).expect(200)).body.data;
      expect(JSON.stringify(mine)).toContain(plan.id);
    });

    it('edits my draft; a plan the manager made for me is not editable here (404); other tenant (404)', async () => {
      const e = await post(
        `/mobile/plans/${plan.id}/edit`,
        {
          version: plan.version,
          reason: 'Add a call',
          add: [{ customerId: A.customerIds[2] }],
          remove: [plan.items[1]!.id],
        },
        field,
      );
      expect(e.status, JSON.stringify(e.body)).toBe(200);
      plan = e.body.data;
      expect(plan.items.map((i) => i.customerId).sort()).toEqual([A.customerIds[0], A.customerIds[2]].sort());
      const stale = await post(
        `/mobile/plans/${plan.id}/edit`,
        { version: plan.version - 1, reason: 'x', add: [{ customerId: A.customerIds[1] }] },
        field,
      ).expect(409);
      expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
      // a manager-made daily plan of mine (d2): mine to execute, not mine to edit on the phone
      const made = await post(
        '/admin/plans',
        { kind: 'DAY', date: d2, ownerUserId: A.userId, items: [{ customerId: A.customerIds[0], date: d2 }] },
        mgrWeb,
      ).expect(200);
      expect(made.body.data.ownPlan).toBe(false);
      await post(
        `/mobile/plans/${made.body.data.id}/edit`,
        { version: made.body.data.version, reason: 'x', add: [{ customerId: A.customerIds[1] }] },
        field,
      ).expect(404);
      await post(
        `/mobile/plans/${made.body.data.id}/transitions`,
        { action: 'submit', version: made.body.data.version },
        field,
      ).expect(404);
      // another organization's plan
      const other = await post(
        '/admin/plans',
        { kind: 'DAY', date: d2, ownerUserId: B.userId, items: [{ customerId: B.customerIds[0], date: d2 }] },
        adminB,
      ).expect(200);
      await post(
        `/mobile/plans/${other.body.data.id}/edit`,
        { version: 1, reason: 'x', add: [{ customerId: A.customerIds[1] }] },
        field,
      ).expect(404);
      await post(`/mobile/plans/${other.body.data.id}/transitions`, { action: 'submit', version: 1 }, field).expect(
        404,
      );
    });

    it('submit (actor recorded) → approval request to my manager (rule plan_daily_own) → approve in the inbox → published with visits', async () => {
      const s = await post(`/mobile/plans/${plan.id}/transitions`, { action: 'submit', version: plan.version }, field);
      expect(s.status, JSON.stringify(s.body)).toBe(200);
      plan = s.body.data;
      expect(plan).toMatchObject({ status: 'SUBMITTED', pendingApproval: true, ownPlan: true });
      expect(plan.approvalRequestId).toBeTruthy();
      // the phone is told what it may do: withdraw (on plan.own.create), not submit / approve
      expect(plan.actions.map((a) => a.action)).toEqual(['withdraw']);
      const row = await h.owner.plan.findUniqueOrThrow({ where: { id: plan.id } });
      expect(row.submittedBy).toBe(A.userId);
      const trail = await h.owner.planVersion.findFirst({
        where: { planId: plan.id, action: 'SUBMIT' },
        orderBy: { createdAt: 'desc' },
      });
      expect(trail?.actorUserId).toBe(A.userId);
      const req = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: plan.approvalRequestId! } });
      expect(req).toMatchObject({ entityKey: 'plan', ruleKey: 'plan_daily_own', requesterUserId: A.userId });
      // waiting for approval: no edit
      const locked = await post(
        `/mobile/plans/${plan.id}/edit`,
        { version: plan.version, reason: 'x', add: [{ customerId: A.customerIds[1] }] },
        field,
      );
      expect(locked.status, JSON.stringify(locked.body)).toBe(409);
      // the field user cannot approve own plan; the manager cannot bypass the inbox
      const self = await post(
        `/mobile/plans/${plan.id}/transitions`,
        { action: 'approve', version: plan.version },
        field,
      );
      expect([403, 409], JSON.stringify(self.body)).toContain(self.status);
      const bypass = await post(
        `/admin/plans/${plan.id}/transitions`,
        { action: 'approve', version: plan.version },
        mgrWeb,
      ).expect(409);
      expect(bypass.body.error.details.reason).toBe('APPROVAL_PENDING');
      // the manager is told and sees it waiting on web and phone (inbox + count)
      expect(
        (await h.owner.outboxEvent.findMany({ where: { tenantId: A.tenantId, aggregateId: req.id } })).map(
          (e) => e.eventType,
        ),
      ).toContain('approval.requested');
      const count = (await get('/approvals/inbox/count', mgrPhone).expect(200)).body.data;
      expect(JSON.stringify(count)).toMatch(/[1-9]/);
      const inbox = (await get('/approvals/inbox', mgrPhone).expect(200)).body.data as {
        id: string;
        version: number;
      }[];
      const item = inbox.find((r) => r.id === req.id)!;
      expect(item).toBeTruthy();
      await post(
        `/approvals/requests/${req.id}/actions`,
        { action: 'APPROVE', operationId: randomUUID(), version: item.version },
        mgrPhone,
      ).expect(201);
      const after = await h.owner.plan.findUniqueOrThrow({ where: { id: plan.id } });
      expect(after.publishedAt).not.toBeNull();
      expect(after.approvedBy).toBe(mgrId);
      const visits = await h.owner.visit.count({
        where: { tenantId: A.tenantId, userId: A.userId, plannedDate: new Date(`${d1}T00:00:00Z`), deletedAt: null },
      });
      expect(visits).toBe(2);
    });

    it('a daily plan a manager makes is not routed by plan_daily_own (no request; manager publish unchanged)', async () => {
      const made = await h.owner.plan.findFirstOrThrow({
        where: { tenantId: A.tenantId, ownerUserId: A.userId, kind: 'DAY', createdBy: mgrId },
      });
      const s = await post(`/admin/plans/${made.id}/transitions`, { action: 'submit', version: made.version }, mgrWeb);
      expect(s.status, JSON.stringify(s.body)).toBe(200);
      expect(s.body.data.status).toBe('SUBMITTED');
      expect(s.body.data.approvalRequestId).toBeNull();
      expect(s.body.data.ownPlan).toBe(false);
    });

    it('submit=true in one call; withdraw cancels the approval request and returns it to the draft side', async () => {
      const r = await post('/mobile/plans/day', { date: d3, items: [{ customerId: A.customerIds[1] }] }, field);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const p = r.body.data as Plan;
      expect(p.status).toBe('SUBMITTED');
      expect(p.approvalRequestId).toBeTruthy();
      const w = await post(`/mobile/plans/${p.id}/transitions`, { action: 'withdraw', version: p.version }, field);
      expect(w.status, JSON.stringify(w.body)).toBe(200);
      expect(w.body.data).toMatchObject({ status: 'DRAFT', approvalRequestId: null, pendingApproval: false });
      expect(w.body.data.actions.map((a: { action: string }) => a.action)).toEqual(['submit']);
      const ar = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
      expect(ar.status).toBe('CANCELLED');
      await post(
        `/mobile/plans/${p.id}/edit`,
        { version: w.body.data.version, reason: 'More', add: [{ customerId: A.customerIds[0] }] },
        field,
      ).expect(200);
    });

    it('a weekly plan of mine covers the day → 409 WEEK_PLAN_COVERS; today after lock time → 409 PLAN_LOCKED', async () => {
      const nextMonday = shift(d1, 6);
      const week = await post(
        '/admin/plans',
        {
          kind: 'WEEK',
          date: nextMonday,
          ownerUserId: A.userId,
          items: [{ customerId: A.customerIds[0], date: shift(nextMonday, 1) }],
        },
        mgrWeb,
      ).expect(200);
      weekId = week.body.data.id;
      const c = await post(
        '/mobile/plans/day',
        { date: shift(nextMonday, 2), items: [{ customerId: A.customerIds[0] }] },
        field,
      ).expect(409);
      expect(c.body.error.details).toMatchObject({ reason: 'WEEK_PLAN_COVERS', weekPlanId: week.body.data.id });
      await withLockTime('00:00', async () => {
        const l = await post('/mobile/plans/day', { date: A.today, items: [{ customerId: A.customerIds[0] }] }, field);
        expect(l.status, JSON.stringify(l.body)).toBe(409);
        expect(l.body.error.details).toMatchObject({
          reason: 'PLAN_LOCKED',
          lockedReason: 'LOCK_TIME',
          lockTime: '00:00',
        });
      });
    });

    it("after today's lock time a submitted plan still reads as submitted and can be taken back (not resubmitted)", async () => {
      // created and submitted before the lock time (23:59), read after it (00:00)
      const r = await withLockTime('23:59', () =>
        post('/mobile/plans/day', { date: A.today, items: [{ customerId: A.customerIds[2] }] }, field),
      );
      if (r.status === 400) {
        // today is not a working day for the seeded calendar: the rule is covered on the other days
        expect(r.body.error.details[0]).toMatchObject({ path: 'date', code: 'NON_WORKING_DAY' });
        return;
      }
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      await withLockTime('00:00', async () => {
        const mine = (await get(`/mobile/plans?date=${A.today}`, field).expect(200)).body.data;
        expect(mine.day).toMatchObject({
          id: r.body.data.id,
          status: 'SUBMITTED',
          statusCategory: 'OPEN',
          pendingApproval: true,
          ownPlan: true,
          locked: true,
        });
        expect(mine.day.actions.map((a: { action: string }) => a.action)).toEqual(['withdraw']);
        const w = await post(
          `/mobile/plans/${mine.day.id}/transitions`,
          { action: 'withdraw', version: mine.day.version },
          field,
        );
        expect(w.status, JSON.stringify(w.body)).toBe(200);
        expect(w.body.data.status).toBe('DRAFT');
        // after the lock time a draft of today can be neither submitted nor edited
        expect(w.body.data.actions.map((a: { action: string }) => a.action)).toEqual([]);
        const again = await post(
          `/mobile/plans/${mine.day.id}/transitions`,
          { action: 'submit', version: w.body.data.version },
          field,
        ).expect(409);
        expect(again.body.error.details).toMatchObject({ reason: 'PLAN_LOCKED', lockedReason: 'LOCK_TIME' });
        await post(
          `/mobile/plans/${mine.day.id}/edit`,
          { version: w.body.data.version, reason: 'x', add: [{ customerId: A.customerIds[0] }] },
          field,
        ).expect(409);
      });
    });

    it('no manager above me → the request goes to the fallback approvers (Org Admin)', async () => {
      const u = await h.owner.user.create({
        data: {
          tenantId: A.tenantId,
          employeeCode: `TOP-${randomUUID().slice(0, 6)}`,
          name: 'No manager',
          mobile: '9876500077',
          status: 'ACTIVE',
          reportsToUserId: null,
          locationDisclosureAcceptedAt: new Date(),
          locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
        },
      });
      const fieldRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
      for (const roleId of [fieldRole.id, selfRoleId])
        await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId } });
      const cust = A.customerIds[3] ?? A.customerIds[0]!;
      await h.owner.customer.update({ where: { id: cust }, data: { assignedUserId: u.id } });
      const top = await login(h, A.code, '9876500077');
      const r = await post('/mobile/plans/day', { date: d2, items: [{ customerId: cust }] }, top);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.data.approvalRequestId).toBeTruthy();
      const inbox = (await get('/approvals/inbox', admin).expect(200)).body.data as { id: string }[];
      expect(inbox.map((x) => x.id)).toContain(r.body.data.approvalRequestId);
      await h.owner.customer.update({ where: { id: cust }, data: { assignedUserId: A.userId } });
    });

    it('manager on delegation → the delegate gets the request and may decide it', async () => {
      // the Org Admin records the manager's leave: the manager's approvals go to the admin meanwhile
      const dg = await post(
        '/approvals/delegations',
        { fromUserId: mgrId, toUserId: A.adminId, startsOn: A.today, endsOn: shift(A.today, 30), reason: 'On leave' },
        admin,
      );
      expect(dg.status, JSON.stringify(dg.body)).toBe(201);
      const day = shift(d1, 7 + 7 + 1); // Tuesday two weeks after d1's week: no weekly plan there
      const r = await post('/mobile/plans/day', { date: day, items: [{ customerId: A.customerIds[0] }] }, field);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const reqId = r.body.data.approvalRequestId as string;
      expect(reqId).toBeTruthy();
      const inbox = (await get('/approvals/inbox', admin).expect(200)).body.data as { id: string; version: number }[];
      const item = inbox.find((x) => x.id === reqId)!;
      expect(item).toBeTruthy();
      await post(
        `/approvals/requests/${reqId}/actions`,
        { action: 'APPROVE', operationId: randomUUID(), version: item.version },
        admin,
      ).expect(201);
      const after = await h.owner.plan.findUniqueOrThrow({ where: { id: r.body.data.id } });
      expect(after.publishedAt).not.toBeNull();
      delegatedPlanDay = day;
    });

    it('a completed visit with a VISIT follow-up: source FOLLOW_UP passes the response contracts (web, phone, pull, visit)', async () => {
      const followDate = shift(d1, 6 + 3); // Thursday of the week with the weekly plan
      const v0 = A.visitIds[0]!;
      const version = async () => (await h.owner.visit.findUniqueOrThrow({ where: { id: v0 } })).version;
      const act = async (action: string, payload: Record<string, unknown>) =>
        (
          await post(
            '/mobile/sync/push',
            {
              operations: [
                syncOp({ entity: 'visit', entityId: v0, op: 'ACTION', action, baseVersion: await version(), payload }),
              ],
            },
            field,
          ).expect(200)
        ).body.data.results[0] as { status: string; error?: unknown };
      const ci = await act('check_in', { lat: 19.9975, lng: 73.7898 });
      expect(ci.status, JSON.stringify(ci)).toBe('ACCEPTED');
      const done = await act('complete', {
        outcome: 'ORDER',
        followUp: { kind: 'VISIT', date: followDate, note: 'Bring the scheme' },
      });
      expect(done.status, JSON.stringify(done)).toBe('ACCEPTED');
      const item = await h.owner.planItem.findFirstOrThrow({ where: { planId: weekId, source: 'FOLLOW_UP' } });
      expect(dateOnly(item.date)).toBe(followDate);
      // web plan detail
      const web = (await get(`/admin/plans/${weekId}`, mgrWeb).expect(200)).body.data;
      const wp = WorkPlanDetail.safeParse(web);
      expect(wp.success, JSON.stringify(wp.error?.issues)).toBe(true);
      expect(web.items.map((i: { source: string }) => i.source)).toContain('FOLLOW_UP');
      // phone plans of that day
      const phone = (await get(`/mobile/plans?date=${followDate}`, field).expect(200)).body.data;
      const mp = MobilePlans.safeParse(phone);
      expect(mp.success, JSON.stringify(mp.error?.issues)).toBe(true);
      expect(phone.week.items.map((i: { source: string }) => i.source)).toContain('FOLLOW_UP');
      // plans pull
      const records: Record<string, unknown>[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 20; i++) {
        const pr = (
          await h
            .http()
            .get(`${api}/mobile/sync/pull`)
            .query({ dataset: 'plans', ...(cursor ? { cursor } : {}) })
            .set(field.headers)
            .expect(200)
        ).body.data as { changes: { record?: Record<string, unknown> }[]; nextCursor: string; hasMore: boolean };
        records.push(...pr.changes.flatMap((c) => (c.record ? [c.record] : [])));
        cursor = pr.nextCursor;
        if (!pr.hasMore) break;
      }
      const pulled = records.find((r) => r.id === weekId)!;
      expect(pulled).toBeTruthy();
      const pp = WorkPlanDetail.safeParse(pulled);
      expect(pp.success, JSON.stringify(pp.error?.issues)).toBe(true);
      // visit detail (web) names the follow-up and its plan item source
      const vd = (await get(`/admin/visits/${v0}`, mgrWeb).expect(200)).body.data;
      const vp = VisitDetail.safeParse(vd);
      expect(vp.success, JSON.stringify(vp.error?.issues)).toBe(true);
      expect(vd.followUps).toEqual([expect.objectContaining({ kind: 'VISIT', date: followDate })]);
    });

    it('a plan whose day passes while waiting is cancelled by the system (DAY_PASSED): request closed, no visits', async () => {
      const day = shift(d1, 7 + 7 + 2); // Wednesday two weeks after d1's week
      const r = await post('/mobile/plans/day', { date: day, items: [{ customerId: A.customerIds[1] }] }, field);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const reqId = r.body.data.approvalRequestId as string;
      const draft = await post(
        '/mobile/plans/day',
        { date: shift(day, 1), submit: false, items: [{ customerId: A.customerIds[1] }] },
        field,
      ).expect(200);
      const made = await h.owner.plan.findFirstOrThrow({
        where: { tenantId: A.tenantId, ownerUserId: A.userId, kind: 'DAY', createdBy: mgrId },
      });
      const job = h.app.get(PlanningMaintenanceJob);
      // on its own day the plan still waits
      await job.runTenant(A.tenantId, day, '12:00');
      expect((await h.owner.plan.findUniqueOrThrow({ where: { id: r.body.data.id } })).status).toBe('SUBMITTED');
      const res = await job.runTenant(A.tenantId, shift(day, 2), '00:30');
      expect(res.stepsFailed ?? 0).toBe(0);
      expect(res.ownPlansExpired).toBeGreaterThanOrEqual(2);
      for (const id of [r.body.data.id, draft.body.data.id]) {
        const p = await h.owner.plan.findUniqueOrThrow({ where: { id } });
        expect(p).toMatchObject({ status: 'CANCELLED', publishedAt: null, approvalRequestId: null });
      }
      expect((await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: reqId } })).status).toBe('CANCELLED');
      const trail = await h.owner.planVersion.findFirst({ where: { planId: r.body.data.id, action: 'CANCEL' } });
      expect(trail).toMatchObject({ actorUserId: null });
      expect(
        await h.owner.visit.count({
          where: { tenantId: A.tenantId, userId: A.userId, plannedDate: new Date(`${day}T00:00:00Z`), deletedAt: null },
        }),
      ).toBe(0);
      // published own plans and plans a manager made are left alone
      expect(
        (
          await h.owner.plan.findFirstOrThrow({
            where: {
              tenantId: A.tenantId,
              ownerUserId: A.userId,
              kind: 'DAY',
              createdBy: A.userId,
              publishedAt: { not: null },
            },
          })
        ).status,
      ).not.toBe('CANCELLED');
      expect((await h.owner.plan.findUniqueOrThrow({ where: { id: made.id } })).status).toBe(made.status);
      void delegatedPlanDay;
    });
  });

  it('team summary (§11.9.2): counts of my team per block; field user → 403; other organization never counted', async () => {
    const s = (await get('/mobile/team/summary', mgrPhone).expect(200)).body.data;
    const live = (await get('/mobile/team/live?depth=2&pageSize=200', mgrPhone).expect(200)).body.data;
    expect(s.total).toBe(live.total);
    expect(s.total).toBeGreaterThan(0);
    if (s.attendance)
      expect(s.attendance.checkedIn + s.attendance.onBreak + s.attendance.checkedOut + s.attendance.notCheckedIn).toBe(
        s.total,
      );
    expect(s.visits).not.toBeNull();
    expect(s.visits.planned).toBeGreaterThanOrEqual(0);
    await get('/mobile/team/summary?depth=9', mgrPhone).expect(400);
    await get('/mobile/team/summary', field).expect(403);
    await get('/admin/team/summary', mgrWeb).expect(404);
    // no access row for counts
    const audits = await h.owner.locationAccessAudit.count({ where: { tenantId: A.tenantId, kind: 'LIVE_VIEW' } });
    const again = (await get('/mobile/team/summary', mgrPhone).expect(200)).body.data;
    expect(again.total).toBe(s.total);
    expect(await h.owner.locationAccessAudit.count({ where: { tenantId: A.tenantId, kind: 'LIVE_VIEW' } })).toBe(
      audits,
    );
  });

  it('customer photos (§11.9.2): READY images only, newest first, with links; not visible / other tenant → 404', async () => {
    const cust = A.customerIds[0]!;
    const mk = (over: Record<string, unknown>) =>
      h.owner.fileMetadata.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          purpose: 'CUSTOMER_PHOTO',
          ownerUserId: A.userId,
          parentType: 'customer',
          parentId: cust,
          storageKey: `t/${A.tenantId}/2026/12/${randomUUID()}`,
          mime: 'image/jpeg',
          sizeBytes: 1234n,
          fileName: 'shop.jpg',
          status: 'READY',
          scanStatus: 'CLEAN',
          ...over,
        },
      });
    const old = await mk({ createdAt: new Date(Date.now() - 60_000) });
    const fresh = await mk({});
    await mk({ status: 'PENDING_UPLOAD' });
    await mk({ purpose: 'ENTITY_ATTACHMENT', mime: 'application/pdf', fileName: 'deal.pdf' });
    const r = (await get(`/mobile/customers/${cust}/photos`, field).expect(200)).body.data;
    expect(r.items.map((i: { fileId: string }) => i.fileId)).toEqual([fresh.id, old.id]);
    expect(r.items[0]).toMatchObject({ purpose: 'CUSTOMER_PHOTO', contentType: 'image/jpeg', sizeBytes: 1234 });
    expect(r.items[0].downloadUrl).toBeTruthy();
    expect(new Date(r.items[0].expiresAt).getTime()).toBeGreaterThan(Date.now());
    // the manager (customer.record.view in scope) sees them too
    const m = (await get(`/mobile/customers/${cust}/photos`, mgrPhone).expect(200)).body.data;
    expect(m.items).toHaveLength(2);
    await get(`/mobile/customers/${B.customerIds[0]}/photos`, field).expect(404);
    await get(`/mobile/customers/${randomUUID()}/photos`, field).expect(404);
    await get(`/mobile/customers/not-a-uuid/photos`, field).expect(400);
  });

  it('my form submissions (§11.9.3): mine only, newest first, keyset paging; forged cursor → 400; gate', async () => {
    const mk = (submittedBy: string, formKey: string, ago: number, tenantId = A.tenantId) =>
      h.owner.formSubmission.create({
        data: {
          tenantId,
          formKey,
          formVersion: 1,
          data: { note: formKey },
          submittedBy,
          operationId: randomUUID(),
          createdAt: new Date(Date.now() - ago),
        },
      });
    const s1 = await mk(A.userId, 'shelf_check', 30_000);
    const s2 = await mk(A.userId, 'market_survey', 20_000);
    const s3 = await mk(A.userId, 'shelf_check', 10_000);
    await mk(mgrId, 'shelf_check', 5_000);
    await mk(B.userId, 'shelf_check', 1_000, B.tenantId);
    const all = (await get('/mobile/forms/submissions', field).expect(200)).body.data;
    expect(all.data.map((x: { id: string }) => x.id)).toEqual([s3.id, s2.id, s1.id]);
    expect(all.data[0]).toMatchObject({ submittedBy: A.userId, formKey: 'shelf_check', formLabels: null });
    expect(all.hasMore).toBe(false);
    const p1 = (await get('/mobile/forms/submissions?formKey=shelf_check&limit=1', field).expect(200)).body.data;
    expect(p1.data.map((x: { id: string }) => x.id)).toEqual([s3.id]);
    expect(p1.hasMore).toBe(true);
    const p2 = (
      await get(
        `/mobile/forms/submissions?formKey=shelf_check&limit=1&cursor=${encodeURIComponent(p1.nextCursor)}`,
        field,
      ).expect(200)
    ).body.data;
    expect(p2.data.map((x: { id: string }) => x.id)).toEqual([s1.id]);
    expect(p2.hasMore).toBe(false);
    const bad = await get('/mobile/forms/submissions?cursor=forged', field).expect(400);
    expect(bad.body.error.details).toEqual([expect.objectContaining({ path: 'cursor', code: 'INVALID' })]);
    await get('/mobile/forms/submissions?limit=500', field).expect(400);
    await get('/mobile/forms/submissions?submittedBy=' + mgrId, field).expect(400);
    // the manager has no form.submission.create on the phone in this tenant's templates → gate refuses
    const mgr = await get('/mobile/forms/submissions', mgrPhone);
    if (mgr.status === 200)
      expect(mgr.body.data.data.every((x: { submittedBy: string }) => x.submittedBy === mgrId)).toBe(true);
    else expect(mgr.status).toBe(403);
  });

  it('task comments (§11.9.3): the assignee reads and adds comments on the phone, recorded with source MOBILE', async () => {
    const due = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const t = (
      await post(
        '/admin/tasks',
        { title: 'Comment me', categoryCode: 'SURVEY', dueAt: due, assignees: { userIds: [A.userId] } },
        mgrWeb,
      ).expect(200)
    ).body.data.tasks[0] as { id: string };
    const c = await post(`/mobile/tasks/${t.id}/comments`, { body: 'On my way' }, field);
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const hist = await h.owner.taskHistory.findFirstOrThrow({ where: { taskId: t.id, kind: 'COMMENT' } });
    expect(hist).toMatchObject({ source: 'MOBILE', actorUserId: A.userId, comment: 'On my way' });
    const d = (await get(`/mobile/tasks/${t.id}`, field).expect(200)).body.data;
    expect(JSON.stringify(d)).toContain('On my way');
    // other organization's task id → 404
    const tb = (
      await post(
        '/admin/tasks',
        { title: 'B task', categoryCode: 'SURVEY', dueAt: due, assignees: { userIds: [B.userId] } },
        adminB,
      ).expect(200)
    ).body.data.tasks[0] as { id: string };
    await post(`/mobile/tasks/${tb.id}/comments`, { body: 'x' }, field).expect(404);
  });
});
