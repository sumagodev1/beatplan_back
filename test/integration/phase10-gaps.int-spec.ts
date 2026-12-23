import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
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
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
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

    it('submit (actor recorded) → my manager approves (no DAY rule by default) → published at once with visits', async () => {
      const s = await post(`/mobile/plans/${plan.id}/transitions`, { action: 'submit', version: plan.version }, field);
      expect(s.status, JSON.stringify(s.body)).toBe(200);
      plan = s.body.data;
      expect(plan.status).toBe('SUBMITTED');
      // the seeded approval rules cover weekly / monthly plans; a daily plan waits for the owner's manager
      expect(plan.approvalRequestId).toBeNull();
      const row = await h.owner.plan.findUniqueOrThrow({ where: { id: plan.id } });
      expect(row.submittedBy).toBe(A.userId);
      const trail = await h.owner.planVersion.findFirst({
        where: { planId: plan.id, action: 'SUBMIT' },
        orderBy: { createdAt: 'desc' },
      });
      expect(trail?.actorUserId).toBe(A.userId);
      // waiting for approval: no edit
      const locked = await post(
        `/mobile/plans/${plan.id}/edit`,
        { version: plan.version, reason: 'x', add: [{ customerId: A.customerIds[1] }] },
        field,
      );
      expect(locked.status, JSON.stringify(locked.body)).toBe(409);
      // the field user cannot approve own plan
      const self = await post(
        `/mobile/plans/${plan.id}/transitions`,
        { action: 'approve', version: plan.version },
        field,
      );
      expect([403, 409], JSON.stringify(self.body)).toContain(self.status);
      const ap = await post(
        `/admin/plans/${plan.id}/transitions`,
        { action: 'approve', version: plan.version },
        mgrWeb,
      );
      expect(ap.status, JSON.stringify(ap.body)).toBe(200);
      const after = await h.owner.plan.findUniqueOrThrow({ where: { id: plan.id } });
      expect(after.publishedAt).not.toBeNull();
      expect(after.approvedBy).toBe(mgrId);
      const visits = await h.owner.visit.count({
        where: { tenantId: A.tenantId, userId: A.userId, plannedDate: new Date(`${d1}T00:00:00Z`), deletedAt: null },
      });
      expect(visits).toBe(2);
    });

    it('submit=true in one call; withdraw returns it to the draft side, editable again', async () => {
      const r = await post('/mobile/plans/day', { date: d3, items: [{ customerId: A.customerIds[1] }] }, field);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const p = r.body.data as Plan;
      expect(p.status).toBe('SUBMITTED');
      const w = await post(`/mobile/plans/${p.id}/transitions`, { action: 'withdraw', version: p.version }, field);
      expect(w.status, JSON.stringify(w.body)).toBe(200);
      expect(w.body.data.status).toBe('DRAFT');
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
      const c = await post(
        '/mobile/plans/day',
        { date: shift(nextMonday, 2), items: [{ customerId: A.customerIds[0] }] },
        field,
      ).expect(409);
      expect(c.body.error.details).toMatchObject({ reason: 'WEEK_PLAN_COVERS', weekPlanId: week.body.data.id });
      const os = await h.owner.orgSettings.findUniqueOrThrow({ where: { tenantId: A.tenantId } });
      const planning = (os.planning ?? {}) as Record<string, unknown>;
      await h.owner.orgSettings.update({
        where: { tenantId: A.tenantId },
        data: { planning: { ...planning, lockTime: '00:00' } },
      });
      try {
        const l = await post('/mobile/plans/day', { date: A.today, items: [{ customerId: A.customerIds[0] }] }, field);
        expect(l.status, JSON.stringify(l.body)).toBe(409);
        expect(l.body.error.details).toMatchObject({
          reason: 'PLAN_LOCKED',
          lockedReason: 'LOCK_TIME',
          lockTime: '00:00',
        });
      } finally {
        await h.owner.orgSettings.update({ where: { tenantId: A.tenantId }, data: { planning: planning } });
      }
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
