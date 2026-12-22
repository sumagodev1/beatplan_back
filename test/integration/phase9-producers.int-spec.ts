import { randomUUID } from 'node:crypto';
import { addDays, dateToDay } from '../../src/common/dates.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { RenewalReminderJob } from '../../src/saas/billing-jobs.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const isSunday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;

/**
 * Phase 9 audit P9-B2: I.8 events that had no producer — PLAN_NEW (plan published to its owner), ASSIGNMENT_NEW (beat
 * assignment, customers reassigned), ROLE_CHANGE, SUBSCRIPTION_EXPIRING (renewal reminders through the pipeline to the
 * Org Admins; the billing e-mail stays). Each reaches the inbox of the right person via the outbox dispatcher.
 */
/** YYYY-MM-DD → DD/MM/YYYY (the default organization date format). */
const dmy = (d: string) => d.split('-').reverse().join('/');

describeDb('Phase 9 audit — notification producers (P9-B2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let mgr: WebSession;
  let admin: WebSession;
  let mgrId = '';
  let adminId = '';

  const send = (m: 'post' | 'put', path: string, body: object, s: WebSession) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession) => h.http().get(`${api}${path}`).set(s.headers);
  const drain = () => h.app.get(OutboxDispatcher).drain(new Date(), { tenantId: A.tenantId });
  const notes = (userId: string, templateKey: string) =>
    h.owner.notification.findMany({
      where: { tenantId: A.tenantId, userId, templateKey },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9N');
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } })).id;
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: { startsWith: 'plan_' } },
      data: { status: 'INACTIVE' },
    });
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...(t.policyDefaults as object), beat: { approvalRequired: false } } },
    });
    await drain();
  });
  afterAll(async () => h?.close());

  it("PLAN_SUBMITTED: no approval rule + approval required → the owner's manager hears (not the submitter)", async () => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = t.policyDefaults as Record<string, unknown>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...pd, beat: { approvalRequired: true } } as never },
    });
    const week = addDays(A.today, 14);
    const p = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: week,
          ownerUserId: A.userId,
          items: [{ itemType: 'VISIT', customerId: A.customerIds[0], date: week }],
        },
        admin,
      ).expect(200)
    ).body.data as { id: string; version: number; status?: string };
    const sub = await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, admin);
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { policyDefaults: pd as never } });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    await drain();
    const n = await notes(mgrId, 'plan.submitted');
    expect(n).toHaveLength(1);
    expect(n[0]!.body).toMatch(/submitted the plan from \d{2}\/\d{2}\/\d{4}$/);
    expect(n[0]!.body).not.toMatch(/^ /);
    expect(await notes(adminId, 'plan.submitted')).toHaveLength(0);
  });

  it('PLAN_SUBMITTED: the manager who submits the plan themselves is not told about it', async () => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = t.policyDefaults as Record<string, unknown>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...pd, beat: { approvalRequired: true } } as never },
    });
    const before = (await notes(mgrId, 'plan.submitted')).length;
    const week = addDays(A.today, 21);
    const p = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: week,
          ownerUserId: A.userId,
          items: [{ itemType: 'VISIT', customerId: A.customerIds[0], date: week }],
        },
        mgr,
      ).expect(200)
    ).body.data as { id: string; version: number };
    const sub = await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, mgr);
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { policyDefaults: pd as never } });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    await drain();
    expect(await notes(mgrId, 'plan.submitted')).toHaveLength(before);
    expect(await notes(A.userId, 'plan.submitted')).toHaveLength(0);
  });

  it('PLAN_NEW: the daily publish tells each owner (not the publisher)', async () => {
    if (isSunday(A.today)) return; // no planned work on the weekly off
    // a weekly plan for the field user, submitted by the manager (approval rules off → approved on submit)
    const p = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: A.today,
          ownerUserId: A.userId,
          items: [{ itemType: 'VISIT', customerId: A.customerIds[0], date: A.today }],
        },
        mgr,
      ).expect(200)
    ).body.data as { id: string; version: number };
    await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, mgr).expect(200);
    await send('post', '/admin/planning/daily/generate', { date: A.today, ownerUserIds: [A.userId] }, mgr).expect(200);
    const pub = await send(
      'post',
      '/admin/planning/daily/publish',
      { date: A.today, ownerUserIds: [A.userId] },
      mgr,
    ).expect(200);
    expect(pub.body.data.plans).toBe(1);
    await drain();
    const n = await notes(A.userId, 'plan.published');
    expect(n).toHaveLength(1);
    expect(n[0]!.body).toContain(dmy(A.today)); // organization date format (simulator re-test)
    expect(n[0]!.link).toMatchObject({ route: 'plans' });
    expect(await notes(mgrId, 'plan.published')).toHaveLength(0);
  });

  it('ASSIGNMENT_NEW: beat assigned to a person; customers reassigned to a person (one notification per call)', async () => {
    const beat = (
      await send(
        'post',
        '/admin/beats',
        { name: 'Producer Beat', customerIds: [A.customerIds[0]!], reason: 'x' },
        admin,
      ).expect(200)
    ).body.data as { id: string; version: number };
    await send(
      'post',
      `/admin/beats/${beat.id}/assignments`,
      { kind: 'USER', targetId: A.userId, effectiveFrom: A.today, version: beat.version, reason: 'x' },
      admin,
    ).expect(200);
    await send(
      'post',
      '/admin/customers/reassign',
      { customerIds: A.customerIds.slice(1, 3), assignedUserId: mgrId, reason: 'Split' },
      admin,
    ).expect(200);
    await drain();
    const toField = await notes(A.userId, 'assignment.new');
    expect(toField).toHaveLength(1);
    expect(toField[0]!.body).toContain('Producer Beat');
    const toMgr = await notes(mgrId, 'assignment.new');
    expect(toMgr).toHaveLength(1);
    expect(toMgr[0]!.body).toMatch(/: \S.* \+1$/); // "<first name> +1" (two customers)
  });

  it('ROLE_CHANGE: the person whose roles changed is told; the admin who changed them is not', async () => {
    const u = (await get(`/admin/users/${mgrId}`, admin).expect(200)).body.data as {
      version: number;
      roles: { id: string }[];
    };
    const roleIds = u.roles.map((r) => r.id);
    const extra = (await get('/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    const add =
      extra.find((r) => !roleIds.includes(r.id) && r.key === 'AUDITOR') ?? extra.find((r) => !roleIds.includes(r.id))!;
    await send(
      'put',
      `/admin/users/${mgrId}/roles`,
      { roleIds: [...roleIds, add.id], reason: 'test', version: u.version },
      admin,
    ).expect(200);
    await drain();
    expect(await notes(mgrId, 'user.role_changed')).toHaveLength(1);
    expect(await notes(adminId, 'user.role_changed')).toHaveLength(0);
  });

  it('SUBSCRIPTION_EXPIRING: renewal reminder reaches the Org Admins in-app (pipeline + delivery log), once', async () => {
    const sub = await h.owner.tenantSubscription.findFirstOrThrow({
      where: { tenantId: A.tenantId, status: { in: ['TRIAL', 'ACTIVE'] } },
    });
    const end = dateToDay(sub.endDate);
    const job = h.app.get(RenewalReminderJob);
    const ctx = { asOf: addDays(end, -30), asOfFixed: true, trigger: 'MANUAL' as const, tenantId: A.tenantId };
    expect(await job.run(ctx)).toMatchObject({ sent: 1 });
    await job.run(ctx); // already handled → nothing new
    await drain();
    const n = await notes(adminId, 'subscription.expiring');
    expect(n).toHaveLength(1);
    expect(n[0]!.body).toContain('30');
    expect(n[0]!.body).toContain(dmy(end));
    // not to field users
    expect(await notes(A.userId, 'subscription.expiring')).toHaveLength(0);
    const d = await h.owner.notificationDelivery.findMany({ where: { notificationId: n[0]!.id } });
    expect(d.map((x) => x.channel)).not.toContain('EMAIL'); // the billing e-mail stays on the job's own path
  });
});
