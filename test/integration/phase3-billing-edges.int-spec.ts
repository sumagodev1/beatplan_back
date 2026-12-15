/**
 * Phase 3 test-engineer — billing edges against real PostgreSQL: reminders at exactly 30/15/7/1 days, trial expiry
 * boundary and grace days, trial conversion / renewal after expiry vs organization status, next-cycle plan change
 * applied at renewal (entitlements, price band), cancelling a scheduled change, forced downgrade with remediation,
 * add-on limits × quantity at the edge, unlimited user plans.
 *
 * Dates are in 2028 so the job runs here never touch the 2027 windows used by phase3-billing.int-spec.ts.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { ConsoleNotificationAdapter } from '../../src/common/notify/console-notification.adapter.js';
import { NotificationAdapter } from '../../src/common/notify/notification.adapter.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  platformLogin,
  runJobAndWait,
  type WebSession,
  webOtpLogin,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 edges — billing dates, renewals, downgrades, add-ons', () => {
  let h: Harness;
  let sa: SA;
  let app: PrismaClient;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    app = createPrismaClient(h.appUrl);
  });
  afterAll(async () => {
    await h.owner.platformSetting.deleteMany({ where: { key: 'billing.policy' } });
    await app.$disconnect();
    await h.close();
  });

  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const body = wizardPayload(over);
    const r = await h.http().post(`${api}/platform/tenants`).set(sa.headers).send(body).expect(200);
    return {
      id: r.body.data.tenant.id as string,
      code: body.company.code,
      contact: body.company.contactEmail,
    };
  };
  const get = (path: string) => h.http().get(`${api}/platform${path}`).set(sa.headers);
  const post = (path: string, body: object) => h.http().post(`${api}/platform${path}`).set(sa.headers).send(body);
  // D4: manual job runs are asynchronous — wait for the run to finish.
  const runJob = async (key: string, asOf: string) => {
    const r = await runJobAndWait(h, sa.headers, key, { asOf, reason: 'Edge test run' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as { status: string; summary: Record<string, number> };
  };
  // D5: paidOn must not be in the future, and PAID needs the full period price.
  const pay = async (id: string) => {
    const price = (await get(`/tenants/${id}/subscription`).expect(200)).body.data.current.priceAmount as string;
    return post(`/tenants/${id}/payments`, {
      amount: price,
      paidOn: '2026-12-01',
      method: 'UPI',
      reason: 'Paid',
    }).expect(200);
  };
  const createUser = (admin: WebSession, n: number | string, level?: object) =>
    h
      .http()
      .post(`${api}/admin/users`)
      .set(admin.headers)
      .send({
        employeeCode: `EDGE-${n}`,
        name: `Edge ${n}`,
        mobile: `96${String(n).padStart(8, '0')}`.slice(0, 10),
        roleKeys: ['FIELD_EMPLOYEE'],
        ...(level ? { level } : {}),
      });
  /** Bulk users written directly (fast); they count as active users. */
  const bulkUsers = async (tenantId: string, count: number, prefix = 'BULK') => {
    const rows = Array.from({ length: count }, (_, i) => ({
      tenantId,
      employeeCode: `${prefix}-${i}`,
      name: `${prefix} ${i}`,
      mobile: `95${String(i).padStart(8, '0')}`,
    }));
    await h.owner.user.createMany({ data: rows });
  };
  const entitlement = async (tenantId: string, key: string) =>
    ((await get(`/tenants/${tenantId}/entitlements`).expect(200)).body.data.items as { key: string }[]).find(
      (i) => i.key === key,
    ) as { key: string; enabled: boolean; limit: number | null; used: number | null; source: string };

  it('renewal reminders go out exactly 30, 15, 7 and 1 days before the period end — once each, none skipped', async () => {
    const notifier = h.app.get<ConsoleNotificationAdapter>(NotificationAdapter);
    const t = await onboard({ subscription: { startDate: '2028-01-01' } }); // GROWTH monthly → ends 2028-01-31
    expect((await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current.endDate).toBe('2028-01-31');
    const sentBefore = notifier.sent.length;
    for (const day of ['2027-12-31', '2028-01-01', '2028-01-02', '2028-01-15', '2028-01-16', '2028-01-20']) {
      await runJob('billing.renewal-reminders', day);
    }
    for (const day of ['2028-01-23', '2028-01-24', '2028-01-29', '2028-01-30', '2028-01-31', '2028-02-01']) {
      await runJob('billing.renewal-reminders', day);
    }
    const rows = await withTenantTx(app, t.id, (tx) =>
      tx.renewalReminder.findMany({ orderBy: { daysBefore: 'desc' } }),
    );
    expect(rows.map((r) => [r.daysBefore, r.status, r.dueOn.toISOString().slice(0, 10), r.recipient])).toEqual([
      [30, 'SENT', '2028-01-01', t.contact],
      [15, 'SENT', '2028-01-16', t.contact],
      [7, 'SENT', '2028-01-24', t.contact],
      [1, 'SENT', '2028-01-30', t.contact],
    ]);
    const mine = notifier.sent.slice(sentBefore).filter((m) => m.tenantId === t.id);
    expect(mine.map((m) => m.data?.daysBefore)).toEqual([30, 15, 7, 1]);
    expect(mine.every((m) => m.data?.periodEnd === '2028-01-31')).toBe(true);
  });

  it('trial expiry: still TRIAL on its last day, EXPIRED (subscription + organization, sessions revoked) the day after', async () => {
    const t = await onboard({ subscription: { trial: true, trialDays: 10, startDate: '2028-02-01' } });
    const sub = (await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current;
    expect(sub).toMatchObject({ status: 'TRIAL', endDate: '2028-02-10', trialEndsOn: '2028-02-10' });
    const admin = await webOtpLogin(h, t.code, '9000000001');

    await runJob('billing.subscription-expiry', '2028-02-10');
    expect((await get(`/tenants/${t.id}`).expect(200)).body.data).toMatchObject({ status: 'TRIAL' });
    await h.http().get(`${api}/admin/entitlements`).set(admin.headers).expect(200);

    await runJob('billing.subscription-expiry', '2028-02-11');
    const detail = (await get(`/tenants/${t.id}`).expect(200)).body.data;
    expect(detail.status).toBe('EXPIRED');
    expect(detail.subscription).toMatchObject({ status: 'EXPIRED' });
    const hist = await h.owner.tenantStatusHistory.findFirstOrThrow({ where: { tenantId: t.id, toStatus: 'EXPIRED' } });
    expect(hist).toMatchObject({ fromStatus: 'TRIAL', actorType: 'SYSTEM' });
    // Org status is checked before the session (guard order) → 403; the sessions themselves are revoked.
    const denied = await h.http().get(`${api}/admin/entitlements`).set(admin.headers);
    expect(denied.status).toBe(403);
    expect(await h.owner.session.count({ where: { tenantId: t.id, revokedAt: null } })).toBe(0);
    // Re-running the same date changes nothing (idempotent).
    await runJob('billing.subscription-expiry', '2028-02-11');
    expect(await h.owner.subscriptionHistory.count({ where: { tenantId: t.id, action: 'EXPIRED' } })).toBe(1);
  });

  it('grace days (billing.policy) postpone trial expiry day by day', async () => {
    await h.owner.platformSetting.upsert({
      where: { key: 'billing.policy' },
      create: { key: 'billing.policy', value: { renewalReminderDays: [30, 15, 7, 1], graceDays: 2 } },
      update: { value: { renewalReminderDays: [30, 15, 7, 1], graceDays: 2 } },
    });
    try {
      const t = await onboard({ subscription: { trial: true, trialDays: 5, startDate: '2028-02-15' } }); // ends 19 Feb
      for (const day of ['2028-02-20', '2028-02-21']) {
        await runJob('billing.subscription-expiry', day);
        expect((await get(`/tenants/${t.id}`).expect(200)).body.data.status).toBe('TRIAL');
      }
      await runJob('billing.subscription-expiry', '2028-02-22');
      expect((await get(`/tenants/${t.id}`).expect(200)).body.data.status).toBe('EXPIRED');
    } finally {
      await h.owner.platformSetting.deleteMany({ where: { key: 'billing.policy' } });
    }
  });

  /**
   * BUG (probable): renewing restarts the subscription but leaves the ORGANIZATION in EXPIRED, so nobody can sign in
   * after "restart after expiry" (contract §3 renew). Renewal should move the organization back to ACTIVE through the
   * lifecycle (EXPIRED → ACTIVE is an allowed transition), or the contract must say a separate status change is needed.
   */
  it('renewing an expired subscription restores access: organization ACTIVE and the Org Admin can sign in', async () => {
    const t = await onboard({ subscription: { trial: true, trialDays: 3, startDate: '2028-02-25' } });
    await runJob('billing.subscription-expiry', '2028-02-28');
    expect((await get(`/tenants/${t.id}`).expect(200)).body.data.status).toBe('EXPIRED');
    const renewed = await post(`/tenants/${t.id}/subscription/renew`, { reason: 'Customer paid the invoice' }).expect(
      200,
    );
    expect(renewed.body.data).toMatchObject({ status: 'ACTIVE' });
    expect((await get(`/tenants/${t.id}`).expect(200)).body.data.status).toBe('ACTIVE');
    const admin = await webOtpLogin(h, t.code, '9000000001');
    await h.http().get(`${api}/admin/entitlements`).set(admin.headers).expect(200);
  });

  /**
   * BUG (probable): converting a trial to a paid subscription leaves the organization in TRIAL (dashboards count it
   * as a trial, the org code stays editable because activated_at is never set).
   */
  it('trial → paid conversion (renew) moves the organization from TRIAL to ACTIVE and locks the org code', async () => {
    const t = await onboard({ subscription: { trial: true, trialDays: 14 } });
    const conv = await post(`/tenants/${t.id}/subscription/renew`, {
      billingCycle: 'ANNUAL',
      reason: 'Trial converted to annual',
    }).expect(200);
    expect(conv.body.data).toMatchObject({ status: 'ACTIVE', billingCycle: 'ANNUAL', paymentStatus: 'PENDING' });
    const hist = await get(`/tenants/${t.id}/subscription/history`).expect(200);
    expect(hist.body.data[0]).toMatchObject({ action: 'CONVERTED' });
    const detail = (await get(`/tenants/${t.id}`).expect(200)).body.data;
    expect(detail).toMatchObject({ status: 'ACTIVE', codeEditable: false });
  });

  it('next-cycle downgrade: entitlements unchanged until renewal, then applied (history, version, modules)', async () => {
    const t = await onboard({ subscription: { startDate: '2028-03-01' } }); // GROWTH monthly, ends 31 Mar
    await pay(t.id);
    const v0 = (await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).entitlementVersion;
    const r = await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: 'STARTER',
      reason: 'Customer downsizes next month',
    }).expect(200);
    expect(r.body.data).toMatchObject({
      applied: 'SCHEDULED',
      preflight: { direction: 'DOWNGRADE', ok: true },
      subscription: { planKey: 'GROWTH', scheduledChange: { planKey: 'STARTER', effectiveDate: '2028-04-01' } },
    });
    expect(r.body.data.preflight.modulesLost).toEqual(
      expect.arrayContaining(['gps_tracking', 'targets', 'tasks', 'expenses', 'approvals']),
    );
    // Still GROWTH until the period ends.
    expect(await entitlement(t.id, 'gps_tracking')).toMatchObject({ enabled: true });
    expect(await entitlement(t.id, 'max_users')).toMatchObject({ limit: 100 });
    expect(await h.owner.entitlementHistory.count({ where: { tenantId: t.id } })).toBe(0);

    await runJob('billing.subscription-expiry', '2028-03-31'); // last day: nothing
    expect((await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current.planKey).toBe('GROWTH');
    await runJob('billing.subscription-expiry', '2028-04-01');
    const cur = (await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current;
    expect(cur).toMatchObject({
      planKey: 'STARTER',
      status: 'ACTIVE',
      startDate: '2028-04-01',
      endDate: '2028-04-30',
      scheduledChange: null,
      paymentStatus: 'PENDING',
    });
    expect(await entitlement(t.id, 'gps_tracking')).toMatchObject({ enabled: false });
    expect(await entitlement(t.id, 'max_users')).toMatchObject({ limit: 25 });
    const tenant = await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } });
    expect(tenant.entitlementVersion).toBeGreaterThan(v0);
    expect(tenant.maxHierarchyLevels).toBe(3);
    const hist = await h.owner.entitlementHistory.findMany({ where: { tenantId: t.id, featureKey: 'gps_tracking' } });
    expect(hist).toEqual([expect.objectContaining({ source: 'RENEWAL', actorType: 'SYSTEM' })]);
  });

  /**
   * BUG: the renewal price is looked up with the depth band of the OLD plan (tenant.max_hierarchy_levels is read
   * before the entitlements of the scheduled plan are applied). GROWTH (5 levels) → STARTER (3 levels) is charged the
   * 4–6 band and levelsBand stays 5 — the customer is overcharged; an upgrade to a deeper plan is undercharged.
   */
  it('a downgrade applied at renewal is priced on the NEW plan depth band', async () => {
    const t = await onboard({ subscription: { startDate: '2028-03-01' } });
    await pay(t.id);
    await post(`/tenants/${t.id}/subscription/change-plan`, { planKey: 'STARTER', reason: 'Downsize' }).expect(200);
    await runJob('billing.subscription-expiry', '2028-04-01');
    const cur = (await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current;
    const starter = await h.owner.subscriptionPlan.findUniqueOrThrow({ where: { key: 'STARTER' } });
    const band13 = await h.owner.planPrice.findFirstOrThrow({
      where: { planId: starter.id, billingCycle: 'MONTHLY', minLevels: 1 },
    });
    expect(cur.planKey).toBe('STARTER');
    expect(cur.levelsBand).toBe(3);
    expect(cur.priceAmount).toBe(band13.amount.toFixed(2));
  });

  it('a scheduled billing-cycle change (MONTHLY → ANNUAL) applies at renewal with the annual period and price', async () => {
    const t = await onboard({ subscription: { startDate: '2028-03-01' } });
    await pay(t.id);
    await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: 'GROWTH',
      billingCycle: 'ANNUAL',
      reason: 'Switch to annual billing',
    }).expect(200);
    await runJob('billing.subscription-expiry', '2028-04-01');
    const cur = (await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current;
    const growth = await h.owner.subscriptionPlan.findUniqueOrThrow({ where: { key: 'GROWTH' } });
    const annual = await h.owner.planPrice.findFirstOrThrow({
      where: { planId: growth.id, billingCycle: 'ANNUAL', minLevels: 4 },
    });
    expect(cur).toMatchObject({ billingCycle: 'ANNUAL', startDate: '2028-04-01', endDate: '2029-03-31' });
    expect(cur.priceAmount).toBe(annual.amount.toFixed(2));
  });

  it('a cancelled scheduled change is not applied at renewal', async () => {
    const t = await onboard({ subscription: { startDate: '2028-03-01' } });
    await pay(t.id);
    await post(`/tenants/${t.id}/subscription/change-plan`, { planKey: 'PROFESSIONAL', reason: 'Upgrade' }).expect(200);
    const c = await post(`/tenants/${t.id}/subscription/cancel-scheduled-change`, { reason: 'Changed mind' }).expect(
      200,
    );
    expect(c.body.data.scheduledChange).toBeNull();
    expect(
      (await post(`/tenants/${t.id}/subscription/cancel-scheduled-change`, { reason: 'Again' }).expect(409)).body.error
        .code,
    ).toBe('INVALID_TRANSITION');
    await runJob('billing.subscription-expiry', '2028-04-01');
    const cur = (await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current;
    expect(cur).toMatchObject({ planKey: 'GROWTH', startDate: '2028-04-01' });
    expect(await entitlement(t.id, 'report_builder')).toMatchObject({ enabled: false });
  });

  /**
   * BUG (probable): a next-cycle change to a plan / cycle that has no price is accepted; at the period end the expiry
   * job cannot price the renewal (VALIDATION_FAILED inside the job), the organization is counted as "failed" and the
   * subscription silently stays ACTIVE past its end date (modules switch off after the grace days). The change
   * request should be refused up front like assign / onboarding do (400 VALIDATION_FAILED, no price).
   */
  it('scheduling a change to a cycle without a price is refused up front', async () => {
    const key = `NOANN${randomUUID().slice(0, 5).toUpperCase()}`;
    await post('/plans', {
      key,
      name: 'Monthly only',
      tierOrder: 70,
      entitlements: [
        { featureKey: 'visits', enabled: true },
        { featureKey: 'max_users', enabled: true, limitValue: 1000 },
        { featureKey: 'max_hierarchy_levels', enabled: true, limitValue: 10 },
      ],
      prices: [{ billingCycle: 'MONTHLY', minLevels: 1, amount: '10.00' }],
      reason: 'Plan without annual price',
    }).expect(200);
    const t = await onboard({ subscription: { startDate: '2028-03-01' } });
    const r = await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: key,
      billingCycle: 'ANNUAL',
      reason: 'Move to a plan without annual price',
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('forced downgrade: refused without force, 400 without remediation plan; forced keeps every user and record', async () => {
    const t = await onboard(); // GROWTH, 100 users, 5 levels
    await bulkUsers(t.id, 26); // admin + 26 = 27 active users > STARTER 25
    // Phase 5: the onboarded reporting tree has the template's 3 levels; a 4th level makes the used depth 4.
    expect(await h.owner.hierarchyLevel.count({ where: { tenantId: t.id, treeKey: 'ORG_REPORTING' } })).toBe(3);
    await h.owner.hierarchyLevel.create({
      data: { tenantId: t.id, treeKey: 'ORG_REPORTING', levelOrder: 40, key: 'L4', labels: { en: 'Beat' } },
    });

    const pre = await get(`/tenants/${t.id}/subscription/preflight?planKey=STARTER`).expect(200);
    expect(pre.body.data).toMatchObject({ direction: 'DOWNGRADE', ok: false, dataDeleted: false });
    expect(pre.body.data.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ featureKey: 'max_users', used: 27, currentLimit: 100, newLimit: 25 }),
        expect.objectContaining({ featureKey: 'max_hierarchy_levels', used: 4, currentLimit: 5, newLimit: 3 }),
      ]),
    );
    const body = { planKey: 'STARTER', effective: 'IMMEDIATE', reason: 'Contract reduced' };
    const refused = await post(`/tenants/${t.id}/subscription/change-plan`, body).expect(409);
    expect(refused.body.error).toMatchObject({ code: 'QUOTA_EXCEEDED', details: { preflight: { ok: false } } });
    const noPlan = await post(`/tenants/${t.id}/subscription/change-plan`, { ...body, force: true }).expect(400);
    expect(noPlan.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'remediationPlan' })]),
    );
    expect((await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current.planKey).toBe('GROWTH');

    const remediationPlan = 'Customer deactivates 2 users and flattens level 4 by Friday';
    const forced = await post(`/tenants/${t.id}/subscription/change-plan`, {
      ...body,
      force: true,
      remediationPlan,
    }).expect(200);
    expect(forced.body.data).toMatchObject({ applied: 'IMMEDIATE', subscription: { planKey: 'STARTER' } });
    // Nothing deleted or deactivated.
    expect(await h.owner.user.count({ where: { tenantId: t.id, status: 'ACTIVE' } })).toBe(27);
    expect(
      await h.owner.hierarchyLevel.count({ where: { tenantId: t.id, treeKey: 'ORG_REPORTING', removedAt: null } }),
    ).toBe(4);
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).maxHierarchyLevels).toBe(3);
    const audit = await h.owner.platformAuditLog.findFirstOrThrow({
      where: { tenantId: t.id, action: 'platform.subscription.downgrade_forced' },
    });
    expect(audit.after).toMatchObject({ remediationPlan });
    expect(audit.actorPlatformUserId).toBe(sa.id);
    // New users are blocked until usage is below the new limit.
    const admin = await webOtpLogin(h, t.code, '9000000001');
    const blocked = await createUser(admin, 1).expect(409);
    expect(blocked.body.error).toMatchObject({ code: 'USER_LIMIT_EXCEEDED', details: { limit: 25, used: 27 } });
    // Phase 5: the tree cannot grow deeper than the new plan depth (4 levels already, limit 3).
    const deep = await h
      .http()
      .post(`${api}/admin/hierarchy/trees/ORG_REPORTING/levels`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ key: 'L5', labels: { en: 'Level 5' }, reason: 'deeper' })
      .expect(409);
    expect(deep.body.error).toMatchObject({ code: 'HIERARCHY_LIMIT_EXCEEDED', details: { limit: 3, current: 4 } });
  });

  it('add-on limits × quantity: quantities add up, the raised limit is enforced to the exact edge, removal is preflighted', async () => {
    const t = await onboard({ subscription: { planKey: 'STARTER' } }); // max_users 25
    await post(`/tenants/${t.id}/subscription/addons`, { addonKey: 'EXTRA_USERS_10', reason: 'More staff' }).expect(
      200,
    );
    const v = await post(`/tenants/${t.id}/subscription/addons`, {
      addonKey: 'EXTRA_USERS_10',
      quantity: 2,
      reason: 'Even more staff',
    }).expect(200);
    const rows = v.body.data.addons.filter(
      (a: { addonKey: string; status: string }) => a.addonKey === 'EXTRA_USERS_10',
    );
    expect(rows).toEqual([expect.objectContaining({ quantity: 3, status: 'ACTIVE' })]);
    expect(await entitlement(t.id, 'max_users')).toMatchObject({ limit: 55, source: 'ADDON' });
    const hist = await h.owner.entitlementHistory.findMany({
      where: { tenantId: t.id, featureKey: 'max_users' },
      orderBy: { createdAt: 'asc' },
    });
    expect(hist.map((x) => [x.previous, x.next, x.source])).toEqual([
      [{ limitValue: 25 }, { limitValue: 35 }, 'ADDON'],
      [{ limitValue: 35 }, { limitValue: 55 }, 'ADDON'],
    ]);

    await bulkUsers(t.id, 53); // admin + 53 = 54
    const admin = await webOtpLogin(h, t.code, '9000000001');
    await createUser(admin, 55).expect(200); // 55th user: exactly at the limit
    const over = await createUser(admin, 56).expect(409);
    expect(over.body.error).toMatchObject({ code: 'USER_LIMIT_EXCEEDED', details: { limit: 55, used: 55 } });

    const rowId = rows[0].id as string;
    const pre = await post(`/tenants/${t.id}/subscription/addons/${rowId}/remove`, { reason: 'Season over' }).expect(
      409,
    );
    expect(pre.body.error.details.preflight.violations[0]).toMatchObject({
      featureKey: 'max_users',
      used: 55,
      newLimit: 25,
    });
    await post(`/tenants/${t.id}/subscription/addons/${rowId}/remove`, { reason: 'Season over', force: true }).expect(
      200,
    );
    expect(await entitlement(t.id, 'max_users')).toMatchObject({ limit: 25, used: 55 });
    expect(await h.owner.user.count({ where: { tenantId: t.id, status: 'ACTIVE' } })).toBe(55);
  });

  it('a LIMIT add-on on an unlimited plan keeps it unlimited', async () => {
    const t = await onboard({ subscription: { planKey: 'ENTERPRISE' } });
    expect(await entitlement(t.id, 'max_users')).toMatchObject({ limit: null });
    await post(`/tenants/${t.id}/subscription/addons`, {
      addonKey: 'EXTRA_USERS_10',
      quantity: 5,
      reason: 'Sold by mistake',
    }).expect(200);
    expect(await entitlement(t.id, 'max_users')).toMatchObject({ limit: null });
  });

  /** BUG: EntitlementService.checkEntitlement maps an unlimited limit (null) to 0 (`?? 0`) → USER_LIMIT_EXCEEDED. */
  it('an organization with unlimited users (ENTERPRISE) can create users', async () => {
    const t = await onboard({ subscription: { planKey: 'ENTERPRISE' } });
    const admin = await webOtpLogin(h, t.code, '9000000001');
    const r = await createUser(admin, 9001);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});
