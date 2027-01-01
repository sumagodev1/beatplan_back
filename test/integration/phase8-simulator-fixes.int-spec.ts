import { randomUUID } from 'node:crypto';
import { seedDemoPlanning } from '../../prisma/seed-demo-planning.js';
import { seedUuid } from '../../prisma/seed-catalogue.js';
import { DEMO, seedDemo } from '../../prisma/seed-demo.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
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

/**
 * Phase 8 simulator findings (2026-12-21), regressions:
 * - B1: weekly plan approval routes from the plan owner (an administrator or a manager submitting an employee's week
 *   reaches the employee's managers; the submitter never approves); the field user submits their own week on the phone
 *   when the workflow permission (`plan.record.submit`) is granted to their role.
 * - B2: plan change requests in the approval engine carry their own labels and a human title (owner + period).
 * - B3: moved work waiting for a week whose plan is already approved / running is appended to it (at approval, and by
 *   the job) and reaches the published daily plan with a visit; manual generation of a locked plan is still refused.
 * - DEMO seed: Today holds only the daily plan's visits (unique stop numbers) and no moved work waits.
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const D = (day: string) => new Date(`${day}T00:00:00Z`);
type Plan = {
  id: string;
  status: string;
  version: number;
  approvalRequestId?: string | null;
  items: { id: string; date: string; customerId: string; source: string; visitId: string | null }[];
};
type S = { headers: Record<string, string> };

describeDb('Phase 8 simulator fixes — B1 owner routing + mobile submit, B2 plan change labels, B3 waiting work', () => {
  let h: Harness;

  const send = (m: 'post' | 'patch', path: string, body: object, s: S) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const draftWeek = async (s: S, owner: string, date: string, items: [string, string][]) =>
    (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date,
          ownerUserId: owner,
          items: items.map(([customerId, d]) => ({ itemType: 'VISIT', customerId, date: d })),
        },
        s,
      ).expect(200)
    ).body.data as Plan;
  const approvers = async (requestId: string, s: S) =>
    (
      (await get(`/approvals/requests/${requestId}`, s).expect(200)).body.data.steps[0].approvers as {
        userId: string;
      }[]
    )
      .map((a) => a.userId)
      .sort();

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  describe('B1 + B2 (approval rules on)', () => {
    let T: Awaited<ReturnType<typeof seedTestTenant>>;
    let admin: WebSession;
    let mgr: WebSession;
    let field: Session;
    let nextWeek = '';

    beforeAll(async () => {
      T = await seedTestTenant(h, 'P8SIM', { customers: 10 });
      admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      mgr = await webLogin(h, T.code, '9876543211');
      field = await login(h, T.code);
      await h.owner.customer.updateMany({ where: { id: { in: T.customerIds } }, data: { assignedUserId: T.userId } });
      await h.owner.visit.updateMany({ where: { tenantId: T.tenantId }, data: { status: 'CANCELLED' } });
      const dow = new Date(`${T.today}T00:00:00Z`).getUTCDay() || 7;
      nextWeek = shift(T.today, 8 - dow);
    });

    it('B1: the administrator submits the employee week → the employee manager approves (no 409 NO_APPROVER)', async () => {
      const p = await draftWeek(admin, T.userId, nextWeek, [[T.customerIds[0]!, nextWeek]]);
      const sub = (
        await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, admin).expect(
          200,
        )
      ).body.data as Plan;
      expect(sub.status).toBe('SUBMITTED');
      expect(await approvers(sub.approvalRequestId!, admin)).toEqual([T.managerId]);
      // B2: the plan request has the plan's labels and a human title (owner + week)
      const d = (await get(`/approvals/requests/${sub.approvalRequestId}`, mgr).expect(200)).body.data;
      expect(d.entityLabels.en).toBe('Plan');
      // B5: labelled action (workflow data, en / hi / mr), Submitted → Approved; locale-neutral title + structured period
      expect(d.action).toBe('submit');
      expect(d.actionLabels).toMatchObject({ en: 'Submit', hi: 'जमा करें', mr: 'सादर करा' });
      expect(d.fromStateLabels).toMatchObject({ en: 'Submitted' });
      expect(d.toStateLabels).toMatchObject({ en: 'Approved' });
      expect(d.title).toMatch(/^Field User · \d{4}-W\d{2}$/);
      expect(d.record.data).toMatchObject({ kind: 'WEEK', periodStart: nextWeek, periodEnd: shift(nextWeek, 6) });
      expect(d.record.data.periodLabel).toBe(d.title.split(' · ')[1]);
    });

    it('B1: the manager submits → never her own approval; the field user submits their own week on the phone', async () => {
      const p = await draftWeek(mgr, T.userId, shift(nextWeek, 7), [[T.customerIds[1]!, shift(nextWeek, 7)]]);
      const sub = (
        await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, mgr).expect(
          200,
        )
      ).body.data as Plan;
      expect(await approvers(sub.approvalRequestId!, admin)).not.toContain(T.managerId);

      // the phone: own WEEK plan, permission of the workflow transition (data) decides
      const mine = await draftWeek(mgr, T.userId, shift(nextWeek, 14), [[T.customerIds[2]!, shift(nextWeek, 14)]]);
      const denied = await send(
        'post',
        `/mobile/plans/${mine.id}/transitions`,
        { action: 'submit', version: mine.version },
        field,
      ).expect(403);
      expect(denied.body.error.code).toBe('FORBIDDEN');
      const roles = (await get('/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
      const fe = roles.find((r) => r.key === 'FIELD_EMPLOYEE')!;
      const role = (await get(`/admin/roles/${fe.id}`, admin).expect(200)).body.data;
      await send(
        'patch',
        `/admin/roles/${fe.id}`,
        {
          permissionKeys: [...role.permissionKeys, 'plan.record.submit'],
          reason: 'field users submit their weeks',
          version: role.version,
        },
        admin,
      ).expect(200);
      const re = await login(h, T.code, undefined, false);
      field = { ...re, deviceId: field.deviceId, headers: { ...re.headers, 'X-Device-Id': field.deviceId } };
      const ok = (
        await send(
          'post',
          `/mobile/plans/${mine.id}/transitions`,
          { action: 'submit', version: mine.version },
          field,
        ).expect(200)
      ).body.data as Plan;
      expect(ok.status).toBe('SUBMITTED');
      expect(await approvers(ok.approvalRequestId!, admin)).toEqual([T.managerId]);
      // only from a draft-side state, only my own weekly plans
      await send(
        'post',
        `/mobile/plans/${mine.id}/transitions`,
        { action: 'approve', version: ok.version },
        field,
      ).expect((r) => expect([403, 409]).toContain(r.status));
      const other = await draftWeek(admin, T.managerId, shift(nextWeek, 14), []);
      await send(
        'post',
        `/mobile/plans/${other.id}/transitions`,
        { action: 'submit', version: other.version },
        field,
      ).expect(404);
      // the manager approves it (the request is hers)
      const r = (await get(`/approvals/requests/${ok.approvalRequestId}`, mgr).expect(200)).body.data;
      await h
        .http()
        .post(`${api}/approvals/requests/${ok.approvalRequestId}/actions`)
        .set(mgr.headers)
        .send({ action: 'APPROVE', version: r.version, operationId: randomUUID() })
        .expect(201);
      expect((await get(`/admin/plans/${mine.id}`, mgr).expect(200)).body.data.status).toBe('APPROVED');
    });

    it('B2: a plan change request has its own labels (entity, action, states) and a human title', async () => {
      // the first plan (submitted by the administrator) approved by the manager
      const plan = (
        await h.owner.plan.findFirstOrThrow({
          where: { tenantId: T.tenantId, ownerUserId: T.userId, status: 'SUBMITTED', kind: 'WEEK' },
          orderBy: { createdAt: 'asc' },
        })
      ).id;
      const reqId = (await get(`/admin/plans/${plan}`, mgr).expect(200)).body.data.approvalRequestId as string;
      const r = (await get(`/approvals/requests/${reqId}`, mgr).expect(200)).body.data;
      await h
        .http()
        .post(`${api}/approvals/requests/${reqId}/actions`)
        .set(mgr.headers)
        .send({ action: 'APPROVE', version: r.version, operationId: randomUUID() })
        .expect(201);
      const p = (await get(`/admin/plans/${plan}`, mgr).expect(200)).body.data as Plan;
      expect(p.status).toBe('APPROVED');
      const cr = (
        await send(
          'post',
          `/admin/plans/${plan}/change-requests`,
          {
            version: p.version,
            reason: 'Customer asked for another day',
            add: [{ itemType: 'VISIT', customerId: T.customerIds[3], date: shift(nextWeek, 1) }],
          },
          admin,
        ).expect(200)
      ).body.data as { approvalRequestId: string | null };
      expect(cr.approvalRequestId).toBeTruthy();
      const d = (await get(`/approvals/requests/${cr.approvalRequestId}`, mgr).expect(200)).body.data;
      expect(d.entityLabels).toMatchObject({ en: 'Plan change' });
      expect(d.actionLabels).toMatchObject({ en: 'Request change' });
      expect(d.fromStateLabels).toMatchObject({ en: 'Pending' });
      expect(d.toStateLabels).toMatchObject({ en: 'Approved' });
      expect(d.title).toMatch(/^Field User · \d{4}-W\d{2}$/);
      expect(d.record.data).toMatchObject({ planKind: 'WEEK', periodStart: nextWeek, periodEnd: shift(nextWeek, 6) });
      expect(d.record.data.periodLabel).toMatch(/^\d{4}-W\d{2}$/);
    });
  });

  it('B3: waiting moved work reaches an approved / running weekly plan (approval + job) with a visit', async () => {
    const T = await seedTestTenant(h, 'P8B3', { customers: 20 });
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const today = T.today;
    // today = the week's 2nd day (settings API), 7 working days, approvals off (submit = approved)
    const isoDow = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
    const st = (await get('/admin/org-settings', admin).expect(200)).body.data;
    await send(
      'patch',
      '/admin/org-settings',
      { weekStart: ((isoDow + 5) % 7) + 1, workingDays: [1, 2, 3, 4, 5, 6, 7], version: st.version, reason: 'x' },
      admin,
    ).expect(200);
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: T.tenantId } });
    await h.owner.approvalRule.updateMany({ where: { tenantId: T.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: T.tenantId },
      data: { policyDefaults: { beat: { approvalRequired: false } } },
    });
    await h.owner.visit.updateMany({ where: { tenantId: T.tenantId }, data: { status: 'CANCELLED' } });
    const other = (
      await send(
        'post',
        '/admin/employees',
        {
          employeeCode: 'B3-2',
          name: 'B3 second',
          mobile: '9822600001',
          roleKeys: ['FIELD_EMPLOYEE'],
          placement: { nodeId: T.nodeIds.ORG_REPORTING!.team },
          reason: 'x',
        },
        admin,
      ).expect(200)
    ).body.data.id as string;
    await h.owner.customer.updateMany({
      where: { id: { in: T.customerIds.slice(0, 10) } },
      data: { assignedUserId: T.userId },
    });
    await h.owner.customer.updateMany({
      where: { id: { in: T.customerIds.slice(10) } },
      data: { assignedUserId: other },
    });
    const submit = async (p: Plan) =>
      (
        await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, admin).expect(
          200,
        )
      ).body.data as Plan;
    const nextStart = shift(today, 6);
    const [a1, a2, b1] = [T.customerIds[0]!, T.customerIds[1]!, T.customerIds[10]!];
    // the second employee's week runs (approved, today published with a visit); the field user's week has two visits
    expect((await submit(await draftWeek(admin, other, today, [[b1, today]]))).status).toBe('APPROVED');
    await submit(
      await draftWeek(admin, T.userId, today, [
        [a1, shift(today, 1)],
        [a2, shift(today, 1)],
      ]),
    );
    await send('post', '/admin/planning/daily/generate', { date: today }, admin).expect(200);
    await send('post', '/admin/planning/daily/publish', { date: today }, admin).expect(200);
    // the field user is absent tomorrow; both visits go to the second employee next week (no plan there yet → wait)
    const ev = (
      await send(
        'post',
        '/admin/replanning-events',
        { userId: T.userId, fromDate: shift(today, 1), toDate: shift(today, 1), reason: 'Sick' },
        admin,
      ).expect(200)
    ).body.data as { affected: { id: string; version: number; customerId: string }[] };
    for (const e of ev.affected)
      await send(
        'post',
        '/admin/exceptions/bulk-actions',
        {
          items: [{ id: e.id, version: e.version }],
          action: 'REASSIGN',
          userId: other,
          date: shift(nextStart, 1),
          reason: 'cover',
        },
        admin,
      ).expect(200);
    const recs = await h.owner.carryForwardRecord.findMany({ where: { tenantId: T.tenantId, newUserId: other } });
    expect(recs).toHaveLength(2);
    expect(recs.every((r) => r.toItemId === null)).toBe(true);
    // (1) job path: one of them was due this week (fixture: time passed) — the running week takes it in, today's
    // published daily plan gets it with a visit; manual generation of the locked plan stays refused
    const late = recs.find((r) => r.customerId === a1)!;
    await h.owner.carryForwardRecord.update({ where: { id: late.id }, data: { newDate: D(shift(today, -1)) } });
    const running = await h.owner.plan.findFirstOrThrow({
      where: { tenantId: T.tenantId, ownerUserId: other, kind: 'WEEK', deletedAt: null },
    });
    const gen = await send('post', `/admin/plans/${running.id}/generate`, { version: running.version }, admin);
    expect(gen.status).toBe(409);
    const r = await h.app.get(PlanningMaintenanceJob).runTenant(T.tenantId, today, '07:00');
    expect(r.stepsFailed ?? 0).toBe(0);
    expect(r.waitingAbsorbed).toBe(1);
    const wk = (await get(`/admin/plans/${running.id}`, admin).expect(200)).body.data as Plan;
    expect(wk.items.find((i) => i.customerId === a1)).toMatchObject({ date: today, source: 'REASSIGNED' });
    expect((await h.owner.carryForwardRecord.findUniqueOrThrow({ where: { id: late.id } })).toItemId).not.toBeNull();
    const dayPlan = await h.owner.plan.findFirstOrThrow({
      where: { tenantId: T.tenantId, ownerUserId: other, kind: 'DAY', deletedAt: null, publishedAt: { not: null } },
    });
    const dayItem = await h.owner.planItem.findFirstOrThrow({ where: { planId: dayPlan.id, customerId: a1 } });
    expect(dayItem.visitId).not.toBeNull();
    expect(
      await h.owner.planVersion.count({ where: { planId: running.id, action: 'CARRY_FORWARD_IN' } }),
    ).toBeGreaterThanOrEqual(1);
    // (2) approval path: next week's plan created with explicit items and approved at once → the waiting one lands
    const nw = await submit(await draftWeek(admin, other, nextStart, [[T.customerIds[11]!, nextStart]]));
    expect(nw.status).toBe('APPROVED');
    expect(nw.items.find((i) => i.customerId === a2)).toMatchObject({
      date: shift(nextStart, 1),
      source: 'REASSIGNED',
    });
    expect(
      await h.owner.carryForwardRecord.count({ where: { tenantId: T.tenantId, toItemId: null, newUserId: other } }),
    ).toBe(0);
    // idempotent: another job run adds nothing
    expect((await h.app.get(PlanningMaintenanceJob).runTenant(T.tenantId, today, '07:30')).waitingAbsorbed ?? 0).toBe(
      0,
    );
  });

  it('DEMO seed: Today = the daily plan visits only (unique stops); no moved work waits', async () => {
    await seedDemo(h.owner);
    const t = await h.owner.tenant.findFirstOrThrow({ where: { code: DEMO.orgCode } });
    const rahul = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.id, mobile: DEMO.mobile } });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: t.timezone }).format(new Date());
    const visits = await h.owner.visit.findMany({
      where: { tenantId: t.id, userId: rahul.id, plannedDate: D(today), deletedAt: null, status: { not: 'CANCELLED' } },
    });
    const day = await h.owner.plan.findFirst({
      where: { tenantId: t.id, ownerUserId: rahul.id, kind: 'DAY', deletedAt: null, publishedAt: { not: null } },
      orderBy: { createdAt: 'desc' },
    });
    const planned = day
      ? (await h.owner.planItem.findMany({ where: { planId: day.id, deletedAt: null } })).map((i) => i.visitId).sort()
      : [];
    expect(visits.map((v) => v.id).sort()).toEqual(planned);
    const seqs = visits.map((v) => v.sequence);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(await h.owner.carryForwardRecord.count({ where: { tenantId: t.id, toItemId: null } })).toBe(0);
    const r = await h.app.get(PlanningMaintenanceJob).runTenant(t.id);
    expect(r.stepsFailed ?? 0).toBe(0);
    expect(await h.owner.carryForwardRecord.count({ where: { tenantId: t.id, toItemId: null } })).toBe(0);
  });

  it('DEMO seed: seeded on any weekday, the daily plan has every outlet once, each stop with a visit of its own', async () => {
    await seedDemo(h.owner);
    const t = await h.owner.tenant.findFirstOrThrow({ where: { code: DEMO.orgCode } });
    const user = (mobile: string) => h.owner.user.findFirstOrThrow({ where: { tenantId: t.id, mobile } });
    const rahul = await user(DEMO.mobile);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: t.timezone }).format(new Date());
    const monday = shift(today, 15 - (D(today).getUTCDay() || 7));
    const seen: [number, number, number, number][] = [];
    for (let i = 0; i < 7; i++) {
      // every second week, so each one starts without a plan of the week before; nothing is kept
      const day = shift(monday, i * 14 + i);
      const undo = new Error('undo');
      await h.owner
        .$transaction(
          async (tx) => {
            const k = (s: string) => seedUuid(`${t.code}:any-weekday:${s}`);
            const manager = rahul.reportsToUserId!;
            const demo = {
              tenantId: t.id,
              userId: rahul.id,
              managerId: manager,
              adminId: manager,
              today: day,
              nodeIds: {},
            };
            const r = await seedDemoPlanning(tx as unknown as PrismaClient, demo, k);
            const stops = await tx.planItem.findMany({ where: { planId: r.dayPlanId!, deletedAt: null } });
            const visits = await tx.visit.count({
              where: { tenantId: t.id, userId: rahul.id, plannedDate: D(day), deletedAt: null },
            });
            const chain = await tx.planItem.count({
              where: { planId: r.weekPlanId, source: 'CARRY_FORWARD', state: 'PLANNED', date: { gte: D(day) } },
            });
            expect(new Set(stops.map((x) => x.visitId)).size).toBe(visits);
            seen.push([i + 1, stops.length, new Set(stops.map((x) => x.customerId)).size, chain]);
            throw undo;
          },
          { timeout: 30_000 },
        )
        .catch((e: unknown) => {
          if (e !== undo) throw e;
        });
    }
    // weekday, stops, outlets, carried visit still ahead (a Sunday has no beat: only the carried visit)
    expect(seen.map(([d, stops, outlets]) => [d, stops - outlets])).toEqual([1, 2, 3, 4, 5, 6, 7].map((d) => [d, 0]));
    expect(seen.every(([, , , chain]) => chain === 1)).toBe(true);
  });
});
