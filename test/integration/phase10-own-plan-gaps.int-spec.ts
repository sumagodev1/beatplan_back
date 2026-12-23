import { randomUUID } from 'node:crypto';
import { PullChange } from '../../src/contracts/sync.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * End-of-phase test review (Phase 10): rules of PHASE10_CONTRACT §11.9 that no other suite proved. What the system does
 * when the world changed between submit and approval (holiday, leave, an approved week), exact retries of edit / submit,
 * audit rows, the version guard, the module gate of my submissions, and whose attendance day a manager's phone pulls.
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const utc = (day: string) => new Date(`${day}T00:00:00Z`);
type S = { headers: Record<string, string> };
type Plan = {
  id: string;
  status: string;
  version: number;
  approvalRequestId: string | null;
  items: { id: string; customerId: string }[];
};

describeDb('Phase 10 — own daily plans between submit and approval, retries, audit, guards', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let monday = '';
  const day = (week: number, dow: number) => shift(monday, week * 7 + dow);

  const req = (method: 'get' | 'post', path: string, s: S, body?: object, key: string = randomUUID()) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key });
    return body ? r.send(body) : r;
  };
  const makeOwn = async (date: string, submit = true, customers = [A.customerIds[0]!]): Promise<Plan> => {
    const r = await req('post', '/mobile/plans/day', field, {
      date,
      submit,
      items: customers.map((customerId) => ({ customerId })),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Plan;
  };
  const approve = async (p: Plan) => {
    const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
    const r = await req('post', `/approvals/requests/${rq.id}/actions`, mgrPhone, {
      action: 'APPROVE',
      operationId: randomUUID(),
      version: rq.version,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  };
  const pullAll = async (dataset: string, s: S): Promise<PullChange[]> => {
    const out: PullChange[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 40; i++) {
      const d = (
        await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query({ dataset, ...(cursor ? { cursor } : {}) })
          .set(s.headers)
          .expect(200)
      ).body.data as { changes: PullChange[]; nextCursor: string; hasMore: boolean };
      out.push(...d.changes);
      cursor = d.nextCursor;
      if (!d.hasMore) return out;
    }
    throw new Error('pull does not end');
  };
  /** Approved by the manager, yet closed by the system with `reason`: no visit, owner told, phone and approver see why. */
  const expectClosedInForce = async (p: Plan, date: string, reason: string) => {
    const row = await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } });
    expect(row).toMatchObject({ status: 'CANCELLED', publishedAt: null, updatedBy: null });
    expect(row.approvedAt).not.toBeNull();
    expect((await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } })).status).toBe(
      'APPROVED',
    );
    const cancel = await h.owner.planVersion.findFirstOrThrow({ where: { planId: p.id, action: 'CANCEL' } });
    expect(cancel).toMatchObject({ reason, actorUserId: null });
    expect(await h.owner.visit.count({ where: { userId: A.userId, plannedDate: utc(date), deletedAt: null } })).toBe(0);
    const told = (
      await h.owner.outboxEvent.findMany({ where: { aggregateId: p.id, eventType: 'notification.requested' } })
    ).map((e) => e.payload as { templateKey: string; recipients: string[]; data: object });
    expect(told).toContainEqual(
      expect.objectContaining({
        templateKey: 'plan.cancelled',
        recipients: [A.userId],
        data: { planId: p.id, date, reason },
      }),
    );
    const tomb = (await pullAll('plans', field)).filter((c) => c.id === p.id).at(-1)!;
    expect(PullChange.safeParse(tomb).success).toBe(true);
    expect(tomb).toMatchObject({ deleted: true, cancellation: { status: 'CANCELLED', reason, kind: 'DAY', date } });
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10T');
    const role = await h.owner.role.create({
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
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.userId, roleId: role.id } });
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
    monday = shift(A.today, 21 - ((utc(A.today).getUTCDay() + 6) % 7));
  });
  afterAll(async () => h?.close());

  describe('the world changed while the plan waited (§11.9.7 "before force")', () => {
    it('the day became a holiday → approved, then closed NON_WORKING_DAY; no visit', async () => {
      const d = day(0, 1);
      const p = await makeOwn(d);
      const cal = await h.owner.calendar.findFirstOrThrow({ where: { tenantId: A.tenantId, isDefault: true } });
      const hol = await h.owner.holiday.create({
        data: { tenantId: A.tenantId, calendarId: cal.id, date: utc(d), name: 'New holiday', typeCode: 'NATIONAL' },
      });
      try {
        await approve(p);
      } finally {
        await h.owner.holiday.delete({ where: { id: hol.id } });
      }
      await expectClosedInForce(p, d, 'NON_WORKING_DAY');
    });

    it('my leave for that day was approved → closed NON_WORKING_DAY; no visit on a leave day', async () => {
      const d = day(0, 2);
      const p = await makeOwn(d);
      await h.owner.leaveRequest.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId: A.userId,
          typeCode: 'CASUAL',
          fromDate: utc(d),
          toDate: utc(d),
          days: 1,
          dayList: [{ date: d, amount: 1 }],
          status: 'APPROVED',
          reason: 'Family',
        },
      });
      await approve(p);
      await expectClosedInForce(p, d, 'NON_WORKING_DAY');
    });

    it('an approved weekly plan covers the day by then → closed WEEK_PLAN_COVERS, the phone gets the week', async () => {
      const d = day(1, 1);
      const p = await makeOwn(d);
      const w = await req('post', '/admin/plans', mgrWeb, {
        kind: 'WEEK',
        date: d,
        ownerUserId: A.userId,
        items: [{ customerId: A.customerIds[1], date: d }],
      });
      expect(w.status, JSON.stringify(w.body)).toBe(200);
      // approved past the listener that closes own plans (as a change racing with this approval)
      await h.owner.plan.update({
        where: { id: w.body.data.id as string },
        data: { status: 'APPROVED', approvedAt: new Date() },
      });
      await approve(p);
      await expectClosedInForce(p, d, 'WEEK_PLAN_COVERS');
      const tomb = (await pullAll('plans', field)).filter((c) => c.id === p.id).at(-1)!;
      expect(tomb.cancellation?.weekPlanId).toBe(w.body.data.id);
    });
  });

  describe('a lost answer: the same call again (Idempotency-Key)', () => {
    it('edit: applied once, the same answer; the key with another body is refused', async () => {
      const p = await makeOwn(day(2, 1), false);
      const key = randomUUID();
      const body = { version: p.version, reason: 'One more', add: [{ customerId: A.customerIds[1] }] };
      const a = await req('post', `/mobile/plans/${p.id}/edit`, field, body, key);
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      const b = await req('post', `/mobile/plans/${p.id}/edit`, field, body, key);
      expect(b.status).toBe(200);
      expect(b.body.data).toEqual(a.body.data);
      expect(await h.owner.planItem.count({ where: { planId: p.id, deletedAt: null } })).toBe(2);
      const other = await req('post', `/mobile/plans/${p.id}/edit`, field, { ...body, reason: 'Other' }, key);
      expect(other.status).toBeGreaterThanOrEqual(400);
      expect(other.status).toBeLessThan(500);
      expect(await h.owner.planItem.count({ where: { planId: p.id, deletedAt: null } })).toBe(2);
    });

    it('submit: one approval request, one notification to the manager', async () => {
      const p = await makeOwn(day(2, 2), false);
      const key = randomUUID();
      const send = () =>
        req('post', `/mobile/plans/${p.id}/transitions`, field, { action: 'submit', version: p.version }, key);
      const a = await send();
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      const b = await send();
      expect(b.status).toBe(200);
      expect(b.body.data.approvalRequestId).toBe(a.body.data.approvalRequestId);
      expect(await h.owner.approvalRequest.count({ where: { tenantId: A.tenantId, recordId: p.id } })).toBe(1);
      expect(
        await h.owner.outboxEvent.count({
          where: { aggregateId: a.body.data.approvalRequestId as string, eventType: 'approval.requested' },
        }),
      ).toBe(1);
    });

    it('task comment from the phone: sent twice, stored once', async () => {
      const t = await req('post', '/admin/tasks', mgrWeb, {
        title: 'Once',
        categoryCode: 'SURVEY',
        dueAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        assignees: { userIds: [A.userId] },
      });
      expect(t.status, JSON.stringify(t.body)).toBe(200);
      const id = t.body.data.tasks[0].id as string;
      const key = randomUUID();
      for (let i = 0; i < 2; i++)
        expect((await req('post', `/mobile/tasks/${id}/comments`, field, { body: 'Shop closed' }, key)).status).toBe(
          200,
        );
      expect(await h.owner.taskHistory.count({ where: { taskId: id, kind: 'COMMENT' } })).toBe(1);
    });
  });

  it('every step of an own plan is audited: who made, sent and took it back; the publish by the system has no actor', async () => {
    const p = await makeOwn(day(2, 3), false);
    const step = async (action: string) => {
      const v = (await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } })).version;
      const r = await req('post', `/mobile/plans/${p.id}/transitions`, field, { action, version: v });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data as Plan;
    };
    await step('submit');
    await step('withdraw');
    await approve(await step('submit'));
    const rows = await h.owner.auditLog.findMany({ where: { entityId: p.id }, orderBy: { createdAt: 'asc' } });
    const actorOf = (action: string) => rows.filter((r) => r.action === action).map((r) => r.actorUserId);
    expect(rows.every((r) => r.tenantId === A.tenantId)).toBe(true);
    expect(actorOf('plan.submit')).toEqual([A.userId, A.userId]);
    expect(actorOf('plan.withdraw')).toEqual([A.userId]);
    expect(actorOf('plan.approve')).toHaveLength(1);
    expect(actorOf('plan.publish')).toEqual([null]);
    expect(rows[0]!.actorUserId).toBe(A.userId);
    expect(rows[0]!.action).toMatch(/^plan\.create/);
  });

  describe('guards of the §11.9 routes', () => {
    const routes = (): ['get' | 'post', string, object?][] => [
      ['post', '/mobile/plans/day', { date: day(3, 1), items: [{ customerId: A.customerIds[0] }] }],
      ['post', `/mobile/plans/${randomUUID()}/edit`, { version: 1, reason: 'x', remove: [randomUUID()] }],
      ['get', '/mobile/team/summary'],
      ['get', `/mobile/customers/${A.customerIds[0]}/photos`],
      ['get', '/mobile/forms/submissions'],
    ];
    it('a build below the minimum → 426 FORCE_UPDATE_REQUIRED, nothing written; a recommended update passes', async () => {
      const set = (data: object) => h.owner.appVersion.update({ where: { platform: 'android' }, data });
      const plans = await h.owner.plan.count({ where: { tenantId: A.tenantId } });
      try {
        await set({ latestBuild: 20, minimumSupportedBuild: 10 });
        for (const [m, p, b] of routes()) {
          const r = await req(m, p, field, b);
          expect(r.status, p).toBe(426);
          expect(r.body.error.code, p).toBe('FORCE_UPDATE_REQUIRED');
        }
        expect(await h.owner.plan.count({ where: { tenantId: A.tenantId } })).toBe(plans);
        await set({ latestBuild: 20, minimumSupportedBuild: 1 });
        await req('get', '/mobile/forms/submissions', field).expect(200);
      } finally {
        await set({ latestBuild: 1, minimumSupportedBuild: 1 });
      }
    });

    it('module of custom records and forms off → my submissions 403 MODULE_NOT_ENABLED', async () => {
      const bump = () =>
        h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      const o = await h.owner.tenantEntitlementOverride.create({
        data: { tenantId: A.tenantId, featureKey: 'dynamic_entities', enabled: false },
      });
      await bump();
      try {
        const r = await req('get', '/mobile/forms/submissions', field);
        expect(r.status).toBe(403);
        expect(r.body.error.code).toBe('MODULE_NOT_ENABLED');
      } finally {
        await h.owner.tenantEntitlementOverride.delete({ where: { id: o.id } });
        await bump();
      }
    });
  });

  it("manager's phone: my day and a team member's on one date each carry their own userId (mobile review 2 #1)", async () => {
    const date = shift(A.today, -3);
    const people = [A.userId, A.managerId];
    for (const userId of people)
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId,
          date: utc(date),
          checkInAt: new Date(`${date}T04:00:00Z`),
        },
      });
    type Att = { date: string; userId?: string };
    const seen = (await pullAll('attendance', mgrPhone))
      .filter((c) => !c.deleted)
      .map((c) => c.record as unknown as Att);
    // without `userId` the phone takes a row as its own
    expect(seen.every((r) => typeof r.userId === 'string')).toBe(true);
    const that = seen.filter((r) => r.date === date).map((r) => r.userId);
    expect(that.sort()).toEqual(people.sort());
    // the field user gets only their own
    const mine = (await pullAll('attendance', field)).filter((c) => !c.deleted).map((c) => c.record as unknown as Att);
    expect(new Set(mine.map((r) => r.userId))).toEqual(new Set([A.userId]));
  });
});
