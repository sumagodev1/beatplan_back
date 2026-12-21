import { randomUUID } from 'node:crypto';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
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
type Item = { id: string; date: string; sequence: number; customerId: string; source: string; visitId: string | null };
type Plan = { id: string; status: string; version: number; items: Item[]; versions: { action: string }[] };

describeDb('Phase 8 module 2 — weekly generation, daily generation + publish → visits, builder support (§2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let adminB: WebSession;
  let field: Session;
  let mon = '';
  let beatId = '';
  let week: Plan;

  const send = (m: 'post' | 'patch' | 'put' | 'delete', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session = admin) => h.http().get(`${api}${path}`).set(s.headers);
  const items = (p: Plan, day: string) => p.items.filter((i) => i.date === day).sort((a, b) => a.sequence - b.sequence);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8G');
    B = await seedTestTenant(h, 'P8H');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    const dow = new Date(`${A.today}T00:00:00Z`).getUTCDay() || 7;
    mon = shift(A.today, 8 - dow); // Monday of next week
    // a beat of four customers on Monday + Wednesday, assigned to the field user from today
    const beat = (
      await send('post', '/admin/beats', {
        name: 'Gen beat',
        preferredDays: ['MON', 'WED'],
        frequencyCode: 'WEEKLY',
        customerIds: [A.customerIds[3], A.customerIds[0], A.customerIds[1], A.customerIds[2]],
        reason: 'test',
      }).expect(200)
    ).body.data;
    beatId = beat.id;
    await send('post', `/admin/beats/${beatId}/assignments`, {
      kind: 'USER',
      targetId: A.userId,
      effectiveFrom: A.today,
      version: beat.version,
      reason: 'test',
    }).expect(200);
    // approvals off for weekly plans in this organization (auto-approve on submit)
    await h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { beat: { approvalRequired: false }, planning: { maxVisitsPerDay: 2 } } },
    });
  });
  afterAll(async () => h.close());

  it('weekly generation: beat days in beat sequence, frequency, capacity skip, idempotent, recurrences, holidays', async () => {
    // holiday on Wednesday → that day is skipped (NON_WORKING)
    await send('post', '/admin/holidays', {
      date: shift(mon, 2),
      name: 'Gen holiday',
      typeCode: 'NATIONAL',
      reason: 'x',
    }).expect(201);
    const r = await send(
      'post',
      '/admin/plans',
      { kind: 'WEEK', date: mon, ownerUserId: A.userId, title: 'Generated', generate: true },
      mgr,
    ).expect(200);
    week = r.body.data;
    // capacity 2 → the first two of the beat sequence on Monday; WEEKLY customers are not planned again on Wednesday
    expect(items(week, mon).map((i) => i.customerId)).toEqual([A.customerIds[3], A.customerIds[0]]);
    expect(items(week, mon).every((i) => i.source === 'GENERATED')).toBe(true);
    expect(items(week, shift(mon, 2))).toHaveLength(0);

    // capacity raised: re-generation adds only what is missing (no duplicates)
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { beat: { approvalRequired: false } } },
    });
    const g = await send('post', `/admin/plans/${week.id}/generate`, { version: week.version }, mgr).expect(200);
    week = g.body.data.plan;
    expect(g.body.data.added).toBe(2);
    expect(items(week, mon).map((i) => i.customerId)).toEqual([
      A.customerIds[3],
      A.customerIds[0],
      A.customerIds[1],
      A.customerIds[2],
    ]);
    expect(week.versions[0]!.action).toBe('GENERATED');
    const again = await send('post', `/admin/plans/${week.id}/generate`, { version: week.version }, mgr).expect(200);
    expect(again.body.data.added).toBe(0);
    week = again.body.data.plan;

    // inactive customer + recurrence on Friday
    await h.owner.customer.update({ where: { id: A.customerIds[4] }, data: { status: 'INACTIVE' } });
    const badRec = await send('post', '/admin/plan-recurrences', {
      ownerUserId: A.userId,
      customerId: A.customerIds[4],
      pattern: 'WEEKLY',
      weekday: 5,
      startDate: A.today,
    }).expect(400);
    expect(badRec.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'customerId', code: 'INACTIVE' })]),
    );
    const noDay = await send('post', '/admin/plan-recurrences', {
      ownerUserId: A.userId,
      customerId: A.customerIds[5],
      pattern: 'WEEKLY',
      startDate: A.today,
    }).expect(400);
    expect(noDay.body.error.details[0]).toMatchObject({ path: 'weekday', code: 'REQUIRED' });
    const rec = (
      await send('post', '/admin/plan-recurrences', {
        ownerUserId: A.userId,
        customerId: A.customerIds[5],
        pattern: 'WEEKLY',
        weekday: 5,
        startDate: A.today,
        purposeCode: 'ORDER',
      }).expect(200)
    ).body.data;
    expect(rec).toMatchObject({ pattern: 'WEEKLY', weekday: 5, active: true, customerName: expect.any(String) });
    const list = await get(`/admin/plan-recurrences?ownerUserId=${A.userId}`).expect(200);
    expect(list.body.data.map((x: { id: string }) => x.id)).toContain(rec.id);
    const g2 = await send('post', `/admin/plans/${week.id}/generate`, { version: week.version }, mgr).expect(200);
    week = g2.body.data.plan;
    const fri = items(week, shift(mon, 4));
    expect(fri).toHaveLength(1);
    expect(fri[0]).toMatchObject({ customerId: A.customerIds[5], source: 'RECURRENCE' });
    // pause → no longer generated (nothing removed)
    const paused = await send('patch', `/admin/plan-recurrences/${rec.id}`, {
      version: rec.version,
      active: false,
    }).expect(200);
    expect(paused.body.data.active).toBe(false);
    await send('delete', `/admin/plan-recurrences/${rec.id}?version=${rec.version}`, {}).expect(409);
    await send('delete', `/admin/plan-recurrences/${rec.id}?version=${paused.body.data.version}`, {}).expect(200);
    // B cannot see / touch A's recurrence
    await send('patch', `/admin/plan-recurrences/${rec.id}`, { version: 3, active: true }, adminB).expect(404);
  });

  it('impact preview: holiday / weekly off conflicts, capacity, inactive customers', async () => {
    // an item on the holiday is a conflict
    const p = (
      await send('post', `/admin/plans/${week.id}/items`, {
        version: week.version,
        items: [{ customerId: A.customerIds[0], date: shift(mon, 2) }],
      }).expect(200)
    ).body.data as Plan;
    const imp = (await get(`/admin/plans/${week.id}/impact`).expect(200)).body.data;
    expect(imp.days).toHaveLength(7);
    expect(imp.days.find((d: { date: string }) => d.date === shift(mon, 2))).toMatchObject({
      working: false,
      reason: 'HOLIDAY',
    });
    expect(imp.days.find((d: { date: string }) => d.date === shift(mon, 6))).toMatchObject({ working: false });
    expect(imp.nonWorkingConflicts).toEqual([expect.objectContaining({ date: shift(mon, 2), reason: 'HOLIDAY' })]);
    expect(imp.ok).toBe(false);
    const holItem = p.items.find((i) => i.date === shift(mon, 2))!;
    week = (
      await send('post', `/admin/plans/${week.id}/items/remove`, { version: p.version, itemIds: [holItem.id] }).expect(
        200,
      )
    ).body.data;
    const ok = (await get(`/admin/plans/${week.id}/impact`).expect(200)).body.data;
    expect(ok).toMatchObject({
      ok: true,
      capacity: [],
      duplicates: [],
      nonWorkingConflicts: [],
      inactiveCustomers: [],
    });
  });

  it('candidates: filters, due, planned dates, bbox and lasso; out-of-scope plans 404', async () => {
    const all = (await get(`/admin/plans/${week.id}/candidates?date=${mon}&pageSize=500`).expect(200)).body;
    const ids = all.data.map((c: { customerId: string }) => c.customerId);
    expect(ids).toContain(A.customerIds[0]);
    expect(ids).not.toContain(A.customerIds[4]); // inactive
    const c0 = all.data.find((c: { customerId: string }) => c.customerId === A.customerIds[0]);
    expect(c0).toMatchObject({ everyNDays: 7, due: true, plannedDates: [mon], beatIds: [beatId] });
    const onBeat = (await get(`/admin/plans/${week.id}/candidates?beatId=${beatId}`).expect(200)).body.data;
    expect(onBeat).toHaveLength(4);
    const lat = c0.lat as number;
    const lng = c0.lng as number;
    const box = await get(
      `/admin/plans/${week.id}/candidates?bbox=${lng - 0.0005},${lat - 0.0005},${lng + 0.0005},${lat + 0.0005}`,
    ).expect(200);
    expect(box.body.data.map((c: { customerId: string }) => c.customerId)).toEqual([A.customerIds[0]]);
    const d = 0.0005;
    const poly = [
      [lng - d, lat - d],
      [lng + d, lat - d],
      [lng + d, lat + d],
      [lng - d, lat + d],
    ]
      .map((p) => p.join(','))
      .join(';');
    const lasso = await get(`/admin/plans/${week.id}/candidates?polygon=${encodeURIComponent(poly)}`).expect(200);
    expect(lasso.body.data.map((c: { customerId: string }) => c.customerId)).toEqual([A.customerIds[0]]);
    await get(`/admin/plans/${week.id}/candidates?bbox=1,2,3`).expect(400);
    await get(`/admin/plans/${week.id}/candidates`, adminB).expect(404);
  });

  it('templates (save from plan, apply by weekday) and copy from another week; skips are reported', async () => {
    const tpl = (
      await send('post', '/admin/plan-templates', { name: 'Monday route', fromPlanId: week.id }, mgr).expect(200)
    ).body.data;
    expect(tpl).toMatchObject({ name: 'Monday route', ownerUserId: A.userId, itemCount: 5 });
    expect(tpl.items.filter((i: { weekday: number }) => i.weekday === 1)).toHaveLength(4);
    const listed = (await get('/admin/plan-templates', mgr).expect(200)).body.data;
    expect(listed.map((t: { id: string }) => t.id)).toContain(tpl.id);
    await get('/admin/plan-templates', adminB)
      .expect(200)
      .expect((r) => expect(r.body.data).toEqual([]));
    await send('post', '/admin/plan-templates', { name: 'Empty' }, mgr).expect(400);

    const next = (
      await send('post', '/admin/plans', { kind: 'WEEK', date: shift(mon, 7), ownerUserId: A.userId }, mgr).expect(200)
    ).body.data as Plan;
    const applied = await send(
      'post',
      `/admin/plans/${next.id}/apply-template`,
      { version: next.version, templateId: tpl.id },
      mgr,
    ).expect(200);
    // Friday's recurrence customer is in the template too; everything fits
    expect(applied.body.data.added).toBe(5);
    expect(applied.body.data.plan.items.every((i: Item) => i.source === 'TEMPLATE')).toBe(true);

    const third = (
      await send('post', '/admin/plans', { kind: 'WEEK', date: shift(mon, 14), ownerUserId: A.userId }, mgr).expect(200)
    ).body.data as Plan;
    // the inactive customer in the source is skipped with a reason
    await h.owner.customer.update({ where: { id: A.customerIds[2] }, data: { status: 'CLOSED' } });
    const copied = await send(
      'post',
      `/admin/plans/${third.id}/copy`,
      { version: third.version, sourcePlanId: week.id },
      mgr,
    ).expect(200);
    expect(copied.body.data.added).toBe(4);
    expect(copied.body.data.skipped).toEqual([
      expect.objectContaining({ customerId: A.customerIds[2], reason: 'INACTIVE' }),
    ]);
    expect(items(copied.body.data.plan, shift(mon, 14)).map((i: Item) => i.source)).toEqual(['COPY', 'COPY', 'COPY']);
    await h.owner.customer.update({ where: { id: A.customerIds[2] }, data: { status: 'ACTIVE' } });
    await send('post', `/admin/plans/${third.id}/copy`, { version: 1, sourcePlanId: week.id }, mgr).expect(409);
    await send(
      'post',
      `/admin/plans/${third.id}/copy`,
      { version: copied.body.data.plan.version, sourcePlanId: third.id },
      mgr,
    ).expect(400);

    const upd = await send(
      'patch',
      `/admin/plan-templates/${tpl.id}`,
      { version: tpl.version, name: 'Mon route' },
      mgr,
    ).expect(200);
    expect(upd.body.data).toMatchObject({ name: 'Mon route', version: tpl.version + 1 });
    await send('delete', `/admin/plan-templates/${tpl.id}?version=${upd.body.data.version}`, {}, mgr).expect(200);
    await send('post', `/admin/plans/${next.id}/apply-template`, { version: 99, templateId: tpl.id }, mgr).expect(409);
  });

  it('daily: generated from the approved weekly plan, published → visits linked to items; idempotent; job', async () => {
    // submit → approved at once (policy beat.approvalRequired=false, no rule)
    const sub = await send(
      'post',
      `/admin/plans/${week.id}/transitions`,
      { action: 'submit', version: week.version },
      mgr,
    ).expect(200);
    expect(sub.body.data.status).toBe('APPROVED');
    const gen = await send('post', '/admin/planning/daily/generate', { date: mon }, mgr).expect(200);
    expect(gen.body.data).toMatchObject({ plans: 1, items: 4, started: 1 });
    expect((await send('post', '/admin/planning/daily/generate', { date: mon }, mgr).expect(200)).body.data.plans).toBe(
      0,
    );
    const dayPlan = (await get(`/admin/plans?kind=DAY&ownerUserId=${A.userId}&from=${mon}&to=${mon}`, mgr).expect(200))
      .body.data[0];
    expect(dayPlan).toMatchObject({ kind: 'DAY', parentPlanId: week.id, itemCount: 4 });
    const weekRow = (await get(`/admin/plans/${week.id}`, mgr).expect(200)).body.data;
    expect(weekRow.status).toBe('IN_PROGRESS');

    const pub = await send('post', '/admin/planning/daily/publish', { date: mon }, mgr).expect(200);
    expect(pub.body.data).toMatchObject({ plans: 1, visits: 4, planIds: [dayPlan.id] });
    expect((await send('post', '/admin/planning/daily/publish', { date: mon }, mgr).expect(200)).body.data.plans).toBe(
      0,
    );
    const day = (await get(`/admin/plans/${dayPlan.id}`, mgr).expect(200)).body.data;
    expect(day).toMatchObject({ locked: true, lockedReason: 'APPROVED' });
    expect(day.publishedAt).not.toBeNull();
    expect(day.items.every((i: Item) => i.visitId)).toBe(true);
    const visits = await h.owner.visit.findMany({
      where: { tenantId: A.tenantId, plannedDate: new Date(`${mon}T00:00:00Z`) },
    });
    expect(visits).toHaveLength(4);
    expect(visits.map((v) => v.sequence).sort()).toEqual([1, 2, 3, 4]);
    expect(day.versions[0].action).toBe('PUBLISH');
    const outbox = await h.owner.outboxEvent.count({ where: { tenantId: A.tenantId, eventType: 'plan.publish' } });
    expect(outbox).toBeGreaterThanOrEqual(1);

    // the phone reads the published day with visit links
    const mine = (await get(`/mobile/plans?date=${mon}`, field).expect(200)).body.data;
    expect(mine.day.items.map((i: Item) => i.visitId)).toEqual(day.items.map((i: Item) => i.visitId));

    // past days cannot be published; out of scope owners 404
    await send('post', '/admin/planning/daily/publish', { date: shift(A.today, -1) }, mgr).expect(400);
    await send('post', '/admin/planning/daily/generate', { date: mon, ownerUserIds: [B.userId] }, mgr).expect(404);

    // job: periods + daily plans for today / tomorrow (nothing approved there) — runs clean and idempotent
    const job = h.app.get(PlanningMaintenanceJob);
    const r1 = await job.runTenant(A.tenantId);
    expect(r1).toMatchObject({ dailyPlans: 0 });
    const r2 = await job.runTenant(A.tenantId, mon);
    expect(r2.dailyPlans).toBe(0); // Monday's exists; Tuesday has no items in the weekly plan
  });

  it('authorization: module off, channel, cross-tenant, permission', async () => {
    await send('post', `/admin/plans/${week.id}/generate`, { version: week.version }, adminB).expect(404);
    await get(`/admin/plans/${week.id}/impact`, adminB).expect(404);
    await h.http().post(`${api}/admin/planning/daily/generate`).set(field.headers).send({ date: mon }).expect(403);
    const ent = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'beat_planning', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    try {
      const off = await get(`/admin/plans/${week.id}/candidates`).expect(403);
      expect(off.body.error.code).toBe('MODULE_NOT_ENABLED');
      await get('/admin/plan-templates').expect(403);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    }
  });
});
