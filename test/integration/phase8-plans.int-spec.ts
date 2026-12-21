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
type Plan = {
  id: string;
  status: string;
  version: number;
  kind: string;
  locked: boolean;
  lockedReason: string | null;
  editable: boolean;
  approvalRequestId: string | null;
  items: { id: string; date: string; sequence: number; customerId: string; source: string }[];
  actions: { action: string }[];
  versions: { version: number; action: string }[];
};

describeDb('Phase 8 module 1 — periods, plans, workflow, approvals (engine), locks, change requests (§1–§2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let adminB: WebSession;
  let field: Session;
  let today = '';
  let nextWeekDay = '';
  let weekPlan: Plan;

  const send = (m: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session = admin) => h.http().get(`${api}${path}`).set(s.headers);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8P');
    B = await seedTestTenant(h, 'P8Q');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    today = A.today;
    // Monday of next week (organization week start = Monday): every test day stays inside that week
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
    nextWeekDay = shift(today, 8 - dow);
  });
  afterAll(async () => h.close());

  it('periods: generated idempotently for the horizon; listed by kind / containing day', async () => {
    const g = await send('post', '/admin/planning/periods/generate', {}).expect(200);
    expect(g.body.data.created).toBeGreaterThan(0);
    const again = await send('post', '/admin/planning/periods/generate', {}).expect(200);
    expect(again.body.data.created).toBe(0);
    const weeks = await get(`/admin/planning/periods?kind=WEEK&containing=${today}`).expect(200);
    expect(weeks.body.data).toHaveLength(1);
    const w = weeks.body.data[0];
    expect(w).toMatchObject({ kind: 'WEEK', status: 'OPEN' });
    expect(w.label).toMatch(/^\d{4}-W\d{2}$/);
    const days = await get(`/admin/planning/periods?kind=DAY&containing=${today}`).expect(200);
    expect(days.body.data[0].parentId).toBe(w.id);
    // isolation: B sees only its own periods
    const b = await get(`/admin/planning/periods?kind=WEEK&containing=${today}`, adminB).expect(200);
    expect(b.body.data.every((p: { id: string }) => p.id !== w.id)).toBe(true);
  });

  it('manager creates the weekly plan of the field user with items; validation; duplicates; capacity', async () => {
    const bad = await send(
      'post',
      '/admin/plans',
      {
        kind: 'WEEK',
        date: nextWeekDay,
        ownerUserId: A.userId,
        items: [
          { customerId: A.customerIds[0], date: shift(nextWeekDay, 30), purposeCode: 'NOPE' },
          { itemType: 'COMMITMENT', metricCode: 'VISIT', value: 3 },
        ],
      },
      mgr,
    ).expect(400);
    expect(bad.body.error.details.map((i: { path: string; code: string }) => `${i.path}:${i.code}`).sort()).toEqual(
      ['items.0.date:OUTSIDE_PERIOD', 'items.0.purposeCode:NOT_IN_LIST', 'items.1.itemType:NOT_ALLOWED'].sort(),
    );
    const r = await send(
      'post',
      '/admin/plans',
      {
        kind: 'WEEK',
        date: nextWeekDay,
        ownerUserId: A.userId,
        title: 'Week plan',
        items: [
          { customerId: A.customerIds[0], date: nextWeekDay, purposeCode: 'ORDER', priorityCode: 'HIGH' },
          { customerId: A.customerIds[1], date: nextWeekDay },
          { customerId: A.customerIds[2], date: shift(nextWeekDay, 1) },
        ],
      },
      mgr,
    ).expect(200);
    weekPlan = r.body.data;
    expect(weekPlan).toMatchObject({
      kind: 'WEEK',
      status: 'DRAFT',
      editable: true,
      locked: false,
      ownerUserId: A.userId,
    });
    expect(weekPlan.items.map((i) => i.sequence)).toEqual([1, 2, 1]);
    expect(weekPlan.actions.map((a) => a.action)).toContain('submit');
    expect(weekPlan.versions[0]).toMatchObject({ version: 1, action: 'CREATED' });
    // one live plan per owner + week
    const dup = await send(
      'post',
      '/admin/plans',
      { kind: 'WEEK', date: nextWeekDay, ownerUserId: A.userId },
      mgr,
    ).expect(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { existingId: weekPlan.id } });
    // duplicate customer on a day refused (policy planning.allowDuplicateVisits = false)
    const d2 = await send(
      'post',
      `/admin/plans/${weekPlan.id}/items`,
      { version: weekPlan.version, items: [{ customerId: A.customerIds[0], date: nextWeekDay }] },
      mgr,
    ).expect(400);
    expect(d2.body.error.details[0]).toMatchObject({ code: 'DUPLICATE_VISIT' });
    // capacity: org policy planning.maxVisitsPerDay = 2 → a third visit on the day is refused
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { planning: { maxVisitsPerDay: 2 } } },
    });
    const cap = await send(
      'post',
      `/admin/plans/${weekPlan.id}/items`,
      { version: weekPlan.version, items: [{ customerId: A.customerIds[2], date: nextWeekDay }] },
      mgr,
    ).expect(400);
    expect(cap.body.error.details[0]).toMatchObject({ code: 'CAPACITY_EXCEEDED', params: { max: 2, planned: 3 } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { policyDefaults: {} } });
    // version conflict
    const stale = await send('patch', `/admin/plans/${weekPlan.id}`, { version: 99, title: 'x' }, mgr).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
  });

  it('edit, sequence, remove; versions are append-only snapshots', async () => {
    let p = (
      await send(
        'patch',
        `/admin/plans/${weekPlan.id}`,
        { version: weekPlan.version, notes: 'Focus ORDER' },
        mgr,
      ).expect(200)
    ).body.data as Plan;
    const day1 = p.items.filter((i) => i.date === nextWeekDay);
    p = (
      await send(
        'put',
        `/admin/plans/${p.id}/sequence`,
        { version: p.version, date: nextWeekDay, itemIds: [day1[1]!.id, day1[0]!.id] },
        mgr,
      ).expect(200)
    ).body.data;
    expect(p.items.filter((i) => i.date === nextWeekDay).map((i) => i.customerId)).toEqual([
      A.customerIds[1],
      A.customerIds[0],
    ]);
    const incomplete = await send(
      'put',
      `/admin/plans/${p.id}/sequence`,
      { version: p.version, date: nextWeekDay, itemIds: [day1[0]!.id] },
      mgr,
    ).expect(400);
    expect(incomplete.body.error.details[0].code).toBe('INCOMPLETE');
    const extra = await send(
      'post',
      `/admin/plans/${p.id}/items`,
      { version: p.version, items: [{ customerId: A.customerIds[3], date: shift(nextWeekDay, 2) }] },
      mgr,
    ).expect(200);
    p = extra.body.data;
    const victim = p.items.find((i) => i.customerId === A.customerIds[3])!;
    p = (
      await send('post', `/admin/plans/${p.id}/items/remove`, { version: p.version, itemIds: [victim.id] }, mgr).expect(
        200,
      )
    ).body.data;
    expect(p.items.some((i) => i.id === victim.id)).toBe(false);
    const versions = (await get(`/admin/plans/${p.id}/versions`, mgr).expect(200)).body.data as {
      version: number;
      action: string;
    }[];
    expect(versions.map((v) => v.action)).toEqual(['ITEMS_REMOVED', 'ITEMS_ADDED', 'SEQUENCED', 'EDITED', 'CREATED']);
    const v3 = (await get(`/admin/plans/${p.id}/versions/3`, mgr).expect(200)).body.data;
    expect(v3.snapshot.items).toHaveLength(3);
    // history rows cannot be changed by the API role
    await expect(
      h.app
        .get((await import('../../src/prisma/prisma.service.js')).PrismaService)
        .withTenant(A.tenantId, (tx) => tx.$executeRaw`UPDATE plan_versions SET action = 'X'`),
    ).rejects.toThrow();
    weekPlan = p;
  });

  it('submit → approval engine routes 1 level up → approve in the inbox → APPROVED (locked)', async () => {
    const s = await send(
      'post',
      `/admin/plans/${weekPlan.id}/transitions`,
      { action: 'submit', version: weekPlan.version },
      mgr,
    ).expect(200);
    const p = s.body.data as Plan;
    expect(p).toMatchObject({ status: 'SUBMITTED', locked: true, lockedReason: 'PENDING_APPROVAL' });
    expect(p.approvalRequestId).toBeTruthy();
    // manual approve refused while the request waits in the inbox
    const manual = await send('post', `/admin/plans/${p.id}/transitions`, {
      action: 'approve',
      version: p.version,
    }).expect(409);
    expect(manual.body.error.details.reason).toBe('APPROVAL_PENDING');
    // the manager (requester) cannot decide; the admin (1 level up) can
    const inbox = await get('/approvals/inbox', admin).expect(200);
    const req = (inbox.body.data as { id: string; version: number; entityKey: string }[]).find(
      (r) => r.id === p.approvalRequestId,
    )!;
    expect(req.entityKey).toBe('plan');
    const detail = await get(`/approvals/requests/${req.id}`, admin).expect(200);
    expect(detail.body.data.record.dataSource).toBe('SNAPSHOT');
    await send(
      'post',
      `/approvals/requests/${req.id}/actions`,
      { action: 'APPROVE', operationId: randomUUID(), version: req.version },
      admin,
    ).expect(201);
    const after = (await get(`/admin/plans/${p.id}`, mgr).expect(200)).body.data as Plan;
    expect(after).toMatchObject({ status: 'APPROVED', locked: true, lockedReason: 'APPROVED', editable: false });
    expect(after.approvalRequestId).toBeNull();
    // locked: direct edits refused
    const edit = await send(
      'post',
      `/admin/plans/${p.id}/items`,
      { version: after.version, items: [{ customerId: A.customerIds[3], date: nextWeekDay }] },
      mgr,
    ).expect(409);
    expect(edit.body.error.details.reason).toBe('PLAN_LOCKED');
    weekPlan = after;
  });

  it('change request on the approved plan → engine → applied as a new version', async () => {
    const cr = await send(
      'post',
      `/admin/plans/${weekPlan.id}/change-requests`,
      {
        version: weekPlan.version,
        reason: 'Customer asked for Friday',
        add: [{ customerId: A.customerIds[3], date: shift(nextWeekDay, 4) }],
      },
      mgr,
    ).expect(200);
    expect(cr.body.data).toMatchObject({ status: 'PENDING', planId: weekPlan.id });
    expect(cr.body.data.approvalRequestId).toBeTruthy();
    // only one pending change per plan
    const second = await send(
      'post',
      `/admin/plans/${weekPlan.id}/change-requests`,
      { version: weekPlan.version + 1, reason: 'x', remove: [weekPlan.items[0]!.id] },
      mgr,
    ).expect(409);
    expect(['CHANGE_PENDING', 'VERSION_CONFLICT']).toContain(second.body.error.details.reason);
    const req = (await get(`/approvals/requests/${cr.body.data.approvalRequestId}`, admin).expect(200)).body.data;
    await send(
      'post',
      `/approvals/requests/${req.id}/actions`,
      { action: 'APPROVE', operationId: randomUUID(), version: req.version },
      admin,
    ).expect(201);
    const p = (await get(`/admin/plans/${weekPlan.id}`, mgr).expect(200)).body.data as Plan & {
      changeRequests: { status: string; appliedVersion: number }[];
    };
    expect(p.status).toBe('APPROVED');
    expect(p.items.some((i) => i.customerId === A.customerIds[3])).toBe(true);
    expect(p.changeRequests[0]).toMatchObject({ status: 'APPROVED', appliedVersion: p.version });
    expect(p.versions[0]!.action).toBe('CHANGE_APPLIED');
    weekPlan = p;
  });

  it('manual approval path without a rule; reject requires a reason → REJECTED → reopen; self-approval refused', async () => {
    // deactivate the weekly rule: plans wait for a manual decision by a plan.record.approve holder
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'plan_weekly_manager' },
      data: { status: 'INACTIVE' },
    });
    const owner2 = A.managerId;
    const created = await send(
      'post',
      '/admin/plans',
      {
        kind: 'WEEK',
        date: nextWeekDay,
        ownerUserId: owner2,
        items: [{ customerId: A.customerIds[4], date: nextWeekDay }],
      },
      admin,
    ).expect(200);
    let p = created.body.data as Plan;
    // the owner (manager) submits their own plan: neither the owner nor the submitter may decide it (SEC8-M1)
    p = (
      await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, mgr).expect(200)
    ).body.data;
    expect(p).toMatchObject({ status: 'SUBMITTED', approvalRequestId: null });
    const self = await send(
      'post',
      `/admin/plans/${p.id}/transitions`,
      { action: 'approve', version: p.version },
      mgr,
    ).expect(403);
    expect(self.body.error.details.reason).toBe('SELF_APPROVAL_FORBIDDEN');
    const noReason = await send('post', `/admin/plans/${p.id}/transitions`, {
      action: 'reject',
      version: p.version,
    }).expect(400);
    expect(noReason.body.error.details[0]).toMatchObject({ path: 'comment', code: 'REQUIRED' });
    p = (
      await send('post', `/admin/plans/${p.id}/transitions`, {
        action: 'reject',
        version: p.version,
        comment: 'Too many visits',
      }).expect(200)
    ).body.data;
    expect(p.status).toBe('REJECTED');
    p = (await send('post', `/admin/plans/${p.id}/transitions`, { action: 'reopen', version: p.version }).expect(200))
      .body.data;
    expect(p).toMatchObject({ status: 'DRAFT', editable: true });
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'plan_weekly_manager' },
      data: { status: 'ACTIVE' },
    });
    const bad = await send('post', `/admin/plans/${p.id}/transitions`, {
      action: 'complete',
      version: p.version,
    }).expect(409);
    expect(bad.body.error.code).toBe('INVALID_TRANSITION');
    // policy beat.approvalRequired = false and no rule → submit approves at once
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'plan_weekly_manager' },
      data: { status: 'INACTIVE' },
    });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { beat: { approvalRequired: false } } },
    });
    const auto = await send('post', `/admin/plans/${p.id}/transitions`, {
      action: 'submit',
      version: p.version,
    }).expect(200);
    expect(auto.body.data.status).toBe('APPROVED');
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { policyDefaults: {} } });
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'plan_weekly_manager' },
      data: { status: 'ACTIVE' },
    });
    const cancelled = await send('post', `/admin/plans/${auto.body.data.id}/transitions`, {
      action: 'cancel',
      version: auto.body.data.version,
      comment: 'Not needed',
    }).expect(200);
    expect(cancelled.body.data.status).toBe('CANCELLED');
  });

  it('daily plan: publish without approval; lock state; field user reads it on mobile (no actions)', async () => {
    const d = await send(
      'post',
      '/admin/plans',
      {
        kind: 'DAY',
        date: nextWeekDay,
        ownerUserId: A.userId,
        items: [{ customerId: A.customerIds[0], date: nextWeekDay }],
      },
      mgr,
    ).expect(200);
    const day = d.body.data as Plan & { parentPlanId: string };
    expect(day.parentPlanId).toBe(weekPlan.id);
    const pub = await send(
      'post',
      `/admin/plans/${day.id}/transitions`,
      { action: 'publish', version: day.version },
      mgr,
    ).expect(200);
    expect(pub.body.data).toMatchObject({ status: 'IN_PROGRESS', locked: true });
    const mine = await get(`/mobile/plans?date=${nextWeekDay}`, field).expect(200);
    expect(mine.body.data.week.id).toBe(weekPlan.id);
    expect(mine.body.data.day.id).toBe(day.id);
    expect(mine.body.data.day.actions).toEqual([]);
  });

  it('field user proposes a change on mobile (policy); module off; channel; cross-tenant; out of scope', async () => {
    const cr = await h
      .http()
      .post(`${api}/mobile/plans/${weekPlan.id}/change-requests`)
      .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
      .send({ version: weekPlan.version, reason: 'Shop closed Friday', remove: [weekPlan.items[0]!.id] })
      .expect(200);
    expect(cr.body.data.status).toBe('PENDING');
    await send('post', `/admin/plan-change-requests/${cr.body.data.id}/cancel`, { version: 1 }, mgr).expect(403);
    // policy off → refused
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { planning: { fieldCanProposeChanges: false } } },
    });
    await h.owner.planChangeRequest.updateMany({ where: { id: cr.body.data.id }, data: { status: 'CANCELLED' } });
    const off = await h
      .http()
      .post(`${api}/mobile/plans/${weekPlan.id}/change-requests`)
      .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
      .send({ version: weekPlan.version, reason: 'x', remove: [weekPlan.items[0]!.id] })
      .expect(403);
    expect(off.body.error.details.reason).toBe('POLICY_FIELD_CHANGES_OFF');
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { policyDefaults: {} } });
    // channel: the web plans API refuses the mobile session; mobile plans refuse web sessions
    await get('/admin/plans', field).expect(403);
    await get('/mobile/plans', admin).expect(403);
    // cross-tenant: 404
    await get(`/admin/plans/${weekPlan.id}`, adminB).expect(404);
    await send(
      'post',
      `/admin/plans/${weekPlan.id}/transitions`,
      { action: 'complete', version: weekPlan.version },
      adminB,
    ).expect(404);
    // out of scope: the field user cannot open the manager's admin plans (no web channel) and mobile only shows own
    const list = await get('/admin/plans?kind=WEEK', mgr).expect(200);
    expect(list.body.data.some((p: { id: string }) => p.id === weekPlan.id)).toBe(true);
    // module off → 403 MODULE_NOT_ENABLED (web + mobile)
    const ent = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'beat_planning', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    for (const r of [await get('/admin/plans', admin), await get('/mobile/plans', field)]) {
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('MODULE_NOT_ENABLED');
    }
    await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
  });
});
