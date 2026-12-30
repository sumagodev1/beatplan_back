import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { ConsoleNotificationAdapter } from '../../src/common/notify/console-notification.adapter.js';
import { NotificationAdapter } from '../../src/common/notify/notification.adapter.js';
import { todayIn } from '../../src/common/dates.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  runJobAndWait,
  seedTestTenant,
  uniqueCode,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 — plans & billing: catalogue, subscriptions, add-ons, payments, reminders, jobs', () => {
  let h: Harness;
  let sa: SA;
  let viewer: SA;
  let app: PrismaClient;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
    app = createPrismaClient(h.appUrl);
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const r = await h.http().post(`${api}/platform/tenants`).set(sa.headers).send(wizardPayload(over)).expect(200);
    return r.body.data.tenant as { id: string; code: string; entitlementVersion: number; configVersion: number };
  };
  const get = (path: string, who: SA = sa) => h.http().get(`${api}/platform${path}`).set(who.headers);
  const post = (path: string, body: object, who: SA = sa) =>
    h.http().post(`${api}/platform${path}`).set(who.headers).send(body);
  // D4: manual runs are asynchronous — wait for the run to finish.
  const runJob = async (key: string, asOf: string, tenantId?: string) => {
    const r = await runJobAndWait(h, sa.headers, key, {
      asOf,
      ...(tenantId ? { tenantId } : {}),
      reason: 'Integration test run',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r;
  };

  it('catalogue: viewers read plans / features / add-ons; only Super Admin creates; duplicates refused', async () => {
    const plans = await get('/plans', viewer).expect(200);
    const growth = plans.body.data.find((p: { key: string }) => p.key === 'GROWTH');
    expect(growth.entitlements).toEqual(
      expect.arrayContaining([
        { featureKey: 'max_users', kind: 'LIMIT', enabled: true, limitValue: 100 },
        { featureKey: 'visits', kind: 'MODULE', enabled: true, limitValue: null },
      ]),
    );
    expect(growth.prices.length).toBeGreaterThan(0);
    expect((await get('/features', viewer).expect(200)).body.data.length).toBeGreaterThan(20);
    expect((await get('/addons', viewer).expect(200)).body.data.map((a: { key: string }) => a.key)).toContain(
      'EXTRA_USERS_10',
    );

    const key = `T${randomUUID().slice(0, 6).toUpperCase()}`;
    const body = {
      key,
      name: 'Test plan',
      tierOrder: 50,
      entitlements: [
        { featureKey: 'visits', enabled: true },
        { featureKey: 'max_users', enabled: true, limitValue: 3 },
      ],
      prices: [{ billingCycle: 'MONTHLY', minLevels: 1, amount: '10.50' }],
      reason: 'New pricing experiment',
    };
    const denied = await post('/plans', body, viewer).expect(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');
    const created = await post('/plans', body).expect(200);
    expect(created.body.data).toMatchObject({ key, isActive: true, version: 1, activeSubscriptions: 0 });
    expect(created.body.data.prices[0]).toMatchObject({ amount: '10.50', currency: 'INR', maxLevels: null });
    expect((await post('/plans', body).expect(409)).body.error.code).toBe('DUPLICATE');
    const bad = await post('/plans', { ...body, key: `${key}X`, entitlements: [{ featureKey: 'nope' }] }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    const noLimit = await post('/plans', {
      ...body,
      key: `${key}Y`,
      entitlements: [{ featureKey: 'max_users', enabled: true }],
    }).expect(400);
    expect(noLimit.body.error.details[0].path).toBe('entitlements.0.limitValue');

    const audit = await h.owner.platformAuditLog.findFirst({
      where: { action: 'platform.plan.created', entityId: created.body.data.id },
    });
    expect(audit?.reason).toBe('New pricing experiment');
  });

  it('upgrade takes effect from the next cycle; the expiry job applies it on renewal (C.1 #7)', async () => {
    const t = await onboard({ subscription: { startDate: '2027-01-01' } });
    // D5: paidOn must not be in the future and PAID needs the full period price.
    const price = (await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current.priceAmount as string;
    await post(`/tenants/${t.id}/payments`, {
      amount: price,
      paidOn: '2026-12-01',
      method: 'BANK_TRANSFER',
      reference: 'NEFT-1',
      reason: 'January invoice paid',
    }).expect(200);

    const r = await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: 'PROFESSIONAL',
      reason: 'Customer upgrade',
    }).expect(200);
    expect(r.body.data).toMatchObject({
      applied: 'SCHEDULED',
      preflight: { direction: 'UPGRADE', ok: true, dataDeleted: false },
      subscription: { planKey: 'GROWTH', scheduledChange: { planKey: 'PROFESSIONAL' } },
    });
    expect(r.body.data.preflight.modulesGained).toEqual(['dynamic_entities', 'integrations', 'report_builder']);
    // Entitlements unchanged until the next cycle.
    const before = await withTenantTx(app, t.id, (tx) =>
      tx.entitlementHistory.count({ where: { source: 'PLAN_CHANGE' } }),
    );
    expect(before).toBe(0);

    const run = await runJob('billing.subscription-expiry', '2027-02-01');
    expect(run.body.data.status).toBe('SUCCEEDED');
    const view = await get(`/tenants/${t.id}/subscription`).expect(200);
    expect(view.body.data.current).toMatchObject({
      planKey: 'PROFESSIONAL',
      status: 'ACTIVE',
      startDate: '2027-02-01',
      endDate: '2027-02-28',
      paymentStatus: 'PENDING',
      scheduledChange: null,
    });
    const hist = await get(`/tenants/${t.id}/subscription/history`).expect(200);
    expect(hist.body.data.map((x: { action: string }) => x.action)).toEqual(
      expect.arrayContaining(['RENEWED', 'PLAN_CHANGE_SCHEDULED', 'PAYMENT_RECORDED']),
    );
    const renewed = hist.body.data.find((x: { action: string }) => x.action === 'RENEWED');
    expect(renewed).toMatchObject({ actorType: 'SYSTEM', effectiveDate: '2027-02-01' });
    const ent = await withTenantTx(app, t.id, (tx) =>
      tx.entitlementHistory.findMany({ where: { source: 'RENEWAL', featureKey: 'report_builder' } }),
    );
    expect(ent[0]).toMatchObject({ previous: { enabled: false }, next: { enabled: true }, actorType: 'SYSTEM' });
  });

  it('downgrade preflight reports violations and is blocked unless forced with a remediation plan', async () => {
    const t = await onboard({
      subscription: { levelQuotas: [{ treeKey: 'ORG_REPORTING', levelOrder: 5, maxUsersInLevel: 2 }] },
    });
    const pre = await get(`/tenants/${t.id}/subscription/preflight?planKey=STARTER`, viewer).expect(200);
    expect(pre.body.data).toMatchObject({
      fromPlanKey: 'GROWTH',
      toPlanKey: 'STARTER',
      direction: 'DOWNGRADE',
      ok: false,
    });
    expect(pre.body.data.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          featureKey: 'max_hierarchy_levels',
          kind: 'LIMIT',
          used: 5,
          currentLimit: 5,
          newLimit: 3,
        }),
      ]),
    );
    expect(pre.body.data.modulesLost).toEqual(['approvals', 'expenses', 'gps_tracking', 'targets', 'tasks']);

    const blocked = await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: 'STARTER',
      effective: 'IMMEDIATE',
      reason: 'Customer asked to downgrade',
    }).expect(409);
    expect(blocked.body.error.code).toBe('QUOTA_EXCEEDED');
    expect(blocked.body.error.details.preflight.violations.length).toBeGreaterThan(0);

    const noPlan = await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: 'STARTER',
      force: true,
      reason: 'Customer asked to downgrade',
    }).expect(400);
    expect(noPlan.body.error.details[0].path).toBe('remediationPlan');

    const forced = await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: 'STARTER',
      effective: 'IMMEDIATE',
      force: true,
      remediationPlan: 'Customer will merge levels 4 and 5 within two weeks',
      reason: 'Customer asked to downgrade',
    }).expect(200);
    expect(forced.body.data).toMatchObject({ applied: 'IMMEDIATE', subscription: { planKey: 'STARTER' } });

    const tenant = await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } });
    expect(tenant.maxHierarchyLevels).toBe(3);
    expect(tenant.entitlementVersion).toBeGreaterThan(t.entitlementVersion);
    expect(tenant.configVersion).toBeGreaterThan(t.configVersion);
    const lost = await withTenantTx(app, t.id, (tx) =>
      tx.entitlementHistory.findFirst({ where: { featureKey: 'gps_tracking', source: 'PLAN_CHANGE' } }),
    );
    expect(lost).toMatchObject({ previous: { enabled: true }, next: { enabled: false }, actorType: 'PLATFORM_USER' });
    const audit = await h.owner.platformAuditLog.findFirst({
      where: { action: 'platform.subscription.downgrade_forced', tenantId: t.id },
    });
    expect(audit?.after).toMatchObject({ remediationPlan: 'Customer will merge levels 4 and 5 within two weeks' });
    // Level quota rows are kept (data is never deleted by a downgrade).
    expect(await h.owner.tenantHierarchyQuota.count({ where: { tenantId: t.id } })).toBe(1);
  });

  it('add-ons raise limits / enable modules with entitlement history; removal is preflighted', async () => {
    const t = await onboard({ subscription: { planKey: 'STARTER' } });
    const a = await post(`/tenants/${t.id}/subscription/addons`, {
      addonKey: 'EXTRA_USERS_10',
      quantity: 2,
      reason: 'Seasonal staff',
    }).expect(200);
    expect(a.body.data.addons).toEqual([
      expect.objectContaining({ addonKey: 'EXTRA_USERS_10', quantity: 2, status: 'ACTIVE' }),
    ]);
    await post(`/tenants/${t.id}/subscription/addons`, { addonKey: 'GPS_TRACKING', reason: 'Tracking pilot' }).expect(
      200,
    );
    const hist = await withTenantTx(app, t.id, (tx) =>
      tx.entitlementHistory.findMany({ where: { source: 'ADDON' }, orderBy: { createdAt: 'asc' } }),
    );
    expect(hist.map((x) => [x.featureKey, x.previous, x.next])).toEqual([
      ['max_users', { limitValue: 25 }, { limitValue: 45 }],
      ['gps_tracking', { enabled: false }, { enabled: true }],
    ]);
    const rowId = a.body.data.addons[0].id as string;
    const removed = await post(`/tenants/${t.id}/subscription/addons/${rowId}/remove`, {
      reason: 'Season over',
    }).expect(200);
    expect(removed.body.data.addons.find((x: { id: string }) => x.id === rowId).status).toBe('REMOVED');
    const again = await post(`/tenants/${t.id}/subscription/addons/${rowId}/remove`, { reason: 'Season over' }).expect(
      409,
    );
    expect(again.body.error.code).toBe('INVALID_TRANSITION');
    const unknown = await post(`/tenants/${t.id}/subscription/addons`, { addonKey: 'NOPE', reason: 'Bad key' }).expect(
      400,
    );
    expect(unknown.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('manual payments are recorded append-only and mark the subscription paid', async () => {
    const t = await onboard();
    const p = await post(`/tenants/${t.id}/payments`, {
      amount: 1999.5,
      paidOn: '2026-12-10',
      method: 'UPI',
      reference: 'UPI-REF-1',
      reason: 'December payment',
    }).expect(200);
    expect(p.body.data).toMatchObject({ amount: '1999.50', currency: 'INR', method: 'UPI', gateway: 'MANUAL' });
    // D5: a partial payment keeps PENDING; PAID once the period price is covered.
    const price = (await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current.priceAmount as string;
    expect(p.body.data).toMatchObject({ paidForPeriod: '1999.50', priceAmount: price, paymentStatus: 'PENDING' });
    const rest = (Number(price) - 1999.5).toFixed(2);
    const p2 = await post(`/tenants/${t.id}/payments`, {
      amount: rest,
      paidOn: '2026-12-10',
      method: 'UPI',
      reason: 'December balance',
    }).expect(200);
    expect(p2.body.data).toMatchObject({ paidForPeriod: price, paymentStatus: 'PAID' });
    expect((await get(`/tenants/${t.id}/subscription`).expect(200)).body.data.current.paymentStatus).toBe('PAID');
    const list = await get(`/tenants/${t.id}/payments`, viewer).expect(200);
    expect(list.body.pagination).toMatchObject({ total: 2 });
    const bad = await post(`/tenants/${t.id}/payments`, {
      amount: '-1',
      paidOn: '2026-12-10',
      method: 'UPI',
      reason: 'Bad amount',
    }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    // The application role cannot rewrite a payment.
    await expect(
      withTenantTx(app, t.id, (tx) => tx.subscriptionPayment.updateMany({ data: { amount: '1' } })),
    ).rejects.toThrow();
  });

  it('renewal reminders: the due reminder is sent once, missed older ones are skipped, re-runs send nothing', async () => {
    const notifier = h.app.get<ConsoleNotificationAdapter>(NotificationAdapter);
    const t = await onboard({ subscription: { startDate: '2027-03-01' } }); // ends 2027-03-31
    const view = await get(`/tenants/${t.id}/subscription`).expect(200);
    expect(view.body.data.reminderDays).toEqual([30, 15, 7, 1]);

    const sentBefore = notifier.sent.length;
    const r1 = await runJob('billing.renewal-reminders', '2027-03-16');
    expect(r1.body.data.summary.sent).toBeGreaterThanOrEqual(1);
    const mine = () =>
      withTenantTx(app, t.id, (tx) => tx.renewalReminder.findMany({ orderBy: { daysBefore: 'desc' } }));
    expect((await mine()).map((r) => [r.daysBefore, r.status])).toEqual([
      [30, 'SKIPPED'],
      [15, 'SENT'],
    ]);
    const msg = notifier.sent.slice(sentBefore).find((m) => m.tenantId === t.id);
    expect(msg).toMatchObject({
      template: 'subscription.renewal_reminder',
      data: { daysBefore: 15, periodEnd: '2027-03-31' },
    });

    await runJob('billing.renewal-reminders', '2027-03-16');
    expect(await mine()).toHaveLength(2);
    await runJob('billing.renewal-reminders', '2027-03-24');
    expect((await mine()).map((r) => [r.daysBefore, r.status])).toEqual([
      [30, 'SKIPPED'],
      [15, 'SENT'],
      [7, 'SENT'],
    ]);
    const list = await get(`/renewal-reminders?tenantId=${t.id}`, viewer).expect(200);
    // D8: the upcoming 1-day reminder is listed as a computed SCHEDULED row before the stored ones.
    expect(list.body.pagination.total).toBe(4);
    expect(list.body.data[0]).toMatchObject({ id: null, status: 'SCHEDULED', daysBefore: 1, dueOn: '2027-03-30' });
    expect(list.body.data[1]).toMatchObject({ tenantCode: t.code, daysBefore: 7, dueOn: '2027-03-24' });
  });

  it('usage metering counts users with a login or synced action in the period (C.2 #6), idempotently', async () => {
    const T = await seedTestTenant(h, 'USG');
    await login(h, T.code);
    const today = todayIn('Asia/Kolkata');
    await runJob('usage.metering', today, T.tenantId);
    await runJob('usage.metering', today, T.tenantId);
    const rows = await withTenantTx(app, T.tenantId, (tx) => tx.usageDaily.findMany());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ activeUsersPeriod: 1, activeUsersDay: 1, totalUsers: expect.any(Number) });
    expect(rows[0]!.activeDevices).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.deviceBuilds).toHaveProperty('android');
    expect(rows[0]!.modules).toContain('visits');

    const jobs = await get('/jobs', viewer).expect(200);
    expect(jobs.body.data.find((j: { key: string }) => j.key === 'usage.metering').lastRun).toMatchObject({
      status: 'SUCCEEDED',
      trigger: 'MANUAL',
      runFor: today,
    });
    expect((await post('/jobs/usage.metering/run', { reason: 'Viewer try' }, viewer).expect(403)).body.error.code).toBe(
      'FORBIDDEN',
    );
    expect((await post('/jobs/nope/run', { reason: 'Unknown job' }).expect(404)).body.error.code).toBe('NOT_FOUND');
  });

  it('extend, assign conflicts and RLS isolation of billing tables', async () => {
    const t = await onboard({ subscription: { trial: true, trialDays: 7, startDate: '2027-05-01' } });
    const ext = await post(`/tenants/${t.id}/subscription/extend`, {
      endDate: '2027-05-20',
      reason: 'Trial extended',
    }).expect(200);
    expect(ext.body.data).toMatchObject({ status: 'TRIAL', endDate: '2027-05-20', trialEndsOn: '2027-05-20' });
    const early = await post(`/tenants/${t.id}/subscription/extend`, { endDate: '2027-05-02', reason: 'Wrong' }).expect(
      400,
    );
    expect(early.body.error.code).toBe('VALIDATION_FAILED');
    const dup = await post(`/tenants/${t.id}/subscription`, {
      planKey: 'GROWTH',
      billingCycle: 'MONTHLY',
      reason: 'Assign again',
    }).expect(409);
    expect(dup.body.error.details.reason).toBe('CURRENT_SUBSCRIPTION_EXISTS');

    const other = await onboard();
    for (const table of ['subscriptionPayment', 'renewalReminder', 'usageDaily'] as const) {
      // Rows of `t` are invisible inside `other`'s RLS context.
      const n = await withTenantTx(app, other.id, (tx) =>
        (tx[table] as unknown as { count: (a: object) => Promise<number> }).count({ where: { tenantId: t.id } }),
      );
      expect(n).toBe(0);
    }
  });

  it('expiry job: an unpaid trial ends → subscription EXPIRED, organization EXPIRED, sessions revoked; renew restores', async () => {
    const code = uniqueCode('EXP');
    const t = await onboard({
      company: { code },
      subscription: { trial: true, trialDays: 5, startDate: '2027-06-01' },
    });
    const r = await runJob('billing.subscription-expiry', '2027-06-06');
    expect(r.body.data.summary.expired).toBeGreaterThanOrEqual(1);
    const detail = await get(`/tenants/${t.id}`).expect(200);
    expect(detail.body.data.status).toBe('EXPIRED');
    const view = await get(`/tenants/${t.id}/subscription`).expect(200);
    expect(view.body.data.current).toMatchObject({ status: 'EXPIRED' });
    const sh = await h.owner.tenantStatusHistory.findFirst({ where: { tenantId: t.id, toStatus: 'EXPIRED' } });
    expect(sh).toMatchObject({ actorType: 'SYSTEM' });

    const renewed = await post(`/tenants/${t.id}/subscription/renew`, { reason: 'Customer paid' }).expect(200);
    expect(renewed.body.data).toMatchObject({ status: 'ACTIVE', planKey: 'GROWTH', paymentStatus: 'PENDING' });
  });
});
