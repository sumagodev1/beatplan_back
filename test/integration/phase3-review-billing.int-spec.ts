/**
 * Phase 3 review fixes (billing / jobs / catalogue / platform roles) against real PostgreSQL:
 * D3 idempotent billing writes, D4 asynchronous audited job runs (asOf ≤ today, tenant scope, lease), D5 payment rules,
 * Da config bump when the subscription flips, C-H2 paid trial renews, C-H3 IMMEDIATE re-pricing, C-M9 price-band check,
 * C-M3 reactivation flag, attachAddon concurrency, S-M7 PLATFORM_SUPPORT, S-L8 idempotency purge.
 *
 * Dates are in 2029 so job runs never touch the windows of the other billing suites.
 */
import { randomUUID } from 'node:crypto';
import { todayIn } from '../../src/common/dates.js';
import {
  createHarness,
  describeDb,
  type Harness,
  platformLogin,
  runJobAndWait,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 review — billing, jobs, catalogue and platform roles', () => {
  let h: Harness;
  let sa: SA;
  let support: SA;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    support = await platformLogin(h, ['PLATFORM_SUPPORT']);
  });
  afterAll(async () => {
    await h.close();
  });

  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const r = await h.http().post(`${api}/platform/tenants`).set(sa.headers).send(wizardPayload(over)).expect(200);
    return { id: r.body.data.tenant.id as string };
  };
  const get = (path: string, who: SA = sa) => h.http().get(`${api}/platform${path}`).set(who.headers);
  const post = (path: string, body: object, headers: Record<string, string> = {}) =>
    h
      .http()
      .post(`${api}/platform${path}`)
      .set({ ...sa.headers, ...headers })
      .send(body);
  type SubView = {
    status: string;
    planKey: string;
    priceAmount: string | null;
    currency: string;
    paymentStatus: string;
    startDate: string;
  };
  const sub = async (id: string): Promise<SubView> =>
    (await get(`/tenants/${id}/subscription`).expect(200)).body.data.current as SubView;
  const configVersion = async (id: string) => (await h.owner.tenant.findUniqueOrThrow({ where: { id } })).configVersion;
  const runJob = async (key: string, body: Record<string, unknown>) => {
    const r = await runJobAndWait(h, sa.headers, key, { reason: 'Review test run', ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as { status: string; summary: Record<string, number>; tenantId: string | null };
  };

  it('D4: a manual run is claimed + audited first, returns RUNNING with its id, and is scoped to one tenant', async () => {
    const t = await onboard({ subscription: { startDate: '2029-01-01' } });
    const r = await post('/jobs/billing.subscription-expiry/run', {
      asOf: '2029-02-01',
      tenantId: t.id,
      reason: 'Scoped run',
    }).expect(200);
    expect(r.body.data).toMatchObject({ status: 'RUNNING', trigger: 'MANUAL', tenantId: t.id, runFor: '2029-02-01' });
    const audit = await h.owner.platformAuditLog.findFirst({
      where: { action: 'platform.job.run', entityId: 'billing.subscription-expiry', tenantId: t.id },
    });
    expect(audit?.after).toMatchObject({ runId: r.body.data.id, status: 'RUNNING' });
    let run = r.body.data;
    while (run.status === 'RUNNING') run = (await get(`/jobs/runs/${run.id}`).expect(200)).body.data;
    expect(run).toMatchObject({ status: 'SUCCEEDED', summary: { checked: 1, attempted: 1 } });
    await get(`/jobs/runs/${randomUUID()}`).expect(404);
    expect(
      (await post('/jobs/usage.metering/run', { tenantId: randomUUID(), reason: 'Nope' }).expect(404)).body.error.code,
    ).toBe('NOT_FOUND');
  });

  it('D4: asOf after today (JOBS_TIMEZONE) → 400 VALIDATION_FAILED when future runs are not allowed', async () => {
    const strict = await createHarness({ JOBS_ALLOW_FUTURE_AS_OF: 'false' });
    try {
      const s = await platformLogin(strict);
      const r = await strict
        .http()
        .post(`${api}/platform/jobs/usage.metering/run`)
        .set(s.headers)
        .send({ asOf: '2099-01-01', reason: 'Future run' })
        .expect(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
      expect(r.body.error.details[0].path).toBe('asOf');
      const { id: tenantId } = await strict.owner.tenant.findFirstOrThrow({ select: { id: true } });
      const ok = await runJobAndWait(strict, s.headers, 'usage.metering', {
        tenantId,
        asOf: todayIn('Asia/Kolkata'), // JOBS_TIMEZONE default
        reason: 'Today run',
      });
      expect(ok.body.data.status).toBe('SUCCEEDED');
    } finally {
      await strict.close();
    }
  });

  it('scheduler lease: a live RUNNING run blocks (409 JOB_RUNNING); a crashed one (lease expired) is closed', async () => {
    const live = await h.owner.platformJobRun.create({
      data: {
        jobKey: 'platform.idempotency-purge',
        runFor: new Date('2029-01-01'),
        trigger: 'SCHEDULE',
        status: 'RUNNING',
        leaseUntil: new Date(Date.now() + 60_000),
      },
    });
    const busy = await post('/jobs/platform.idempotency-purge/run', { reason: 'While running' }).expect(409);
    expect(busy.body.error.details.reason).toBe('JOB_RUNNING');
    await h.owner.platformJobRun.update({ where: { id: live.id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    const run = await runJob('platform.idempotency-purge', {});
    expect(run.status).toBe('SUCCEEDED');
    expect(await h.owner.platformJobRun.findUniqueOrThrow({ where: { id: live.id } })).toMatchObject({
      status: 'FAILED',
      error: expect.stringContaining('Lease expired'),
    });
  });

  it('S-L8: the purge job deletes expired platform idempotency records only', async () => {
    const mk = (expiresAt: Date) =>
      h.owner.platformIdempotencyRecord.create({
        data: {
          platformUserId: sa.id,
          key: randomUUID(),
          method: 'POST',
          path: '/x',
          requestHash: 'h',
          status: 'COMPLETED',
          responseBody: { secret: 'pii' },
          expiresAt,
        },
      });
    const old = await mk(new Date(Date.now() - 1000));
    const fresh = await mk(new Date(Date.now() + 3_600_000));
    const run = await runJob('platform.idempotency-purge', {});
    expect(run.summary.deleted).toBeGreaterThanOrEqual(1);
    expect(await h.owner.platformIdempotencyRecord.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await h.owner.platformIdempotencyRecord.findUnique({ where: { id: fresh.id } })).not.toBeNull();
  });

  it('D5: payment validation; partial payments keep PENDING; D3: the same Idempotency-Key records once', async () => {
    const t = await onboard();
    const s = await sub(t.id);
    const base = { paidOn: '2026-12-01', method: 'UPI', reason: 'Payment' };
    const bad = async (body: object, path: string) => {
      const r = await post(`/tenants/${t.id}/payments`, { ...base, ...body }).expect(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(r.body.error.details)).toContain(path);
    };
    await bad({ amount: '0' }, 'amount');
    await bad({ amount: '10', paidOn: '2099-01-01' }, 'paidOn');
    await bad({ amount: '10', currency: 'USD' }, 'currency');
    await bad({ amount: '10', periodStart: '2026-12-10', periodEnd: '2026-12-01' }, 'period');

    const key = randomUUID();
    const [a, b] = await Promise.all([
      post(`/tenants/${t.id}/payments`, { ...base, amount: '1' }, { 'Idempotency-Key': key }),
      post(`/tenants/${t.id}/payments`, { ...base, amount: '1' }, { 'Idempotency-Key': key }),
    ]);
    expect([a.status, b.status].sort()).toEqual(expect.arrayContaining([200]));
    const replay = await post(`/tenants/${t.id}/payments`, { ...base, amount: '1' }, { 'Idempotency-Key': key }).expect(
      200,
    );
    expect(replay.body.data).toMatchObject({
      paymentStatus: 'PENDING',
      paidForPeriod: '1.00',
      priceAmount: s.priceAmount,
    });
    const n = await h.owner.subscriptionPayment.count({ where: { tenantId: t.id } });
    expect(n).toBe(1);
    expect((await sub(t.id)).paymentStatus).toBe('PENDING');
  });

  it('C-H2 + Da: a PAID auto-renew trial renews at trial end (not expired); renew/expire bump config_version', async () => {
    const t = await onboard({ subscription: { trial: true, trialDays: 5, startDate: '2029-03-01' } });
    await post(`/tenants/${t.id}/payments`, {
      amount: (await sub(t.id)).priceAmount ?? '1',
      paidOn: '2026-12-01',
      method: 'UPI',
      reason: 'Trial converted',
    }).expect(200);
    await h.owner.tenantSubscription.updateMany({ where: { tenantId: t.id }, data: { paymentStatus: 'PAID' } });
    const cv0 = await configVersion(t.id);
    const r = await runJob('billing.subscription-expiry', { asOf: '2029-03-06', tenantId: t.id });
    expect(r.summary).toMatchObject({ renewed: 1, expired: 0 });
    const s = await sub(t.id);
    expect(s).toMatchObject({ status: 'ACTIVE', startDate: '2029-03-06' });
    expect((await get(`/tenants/${t.id}`).expect(200)).body.data.status).toBe('ACTIVE');
    const cv1 = await configVersion(t.id);
    expect(cv1).toBeGreaterThan(cv0);

    // Unpaid at the end of the period → expired, config bumped again (subscriptionActive flips to false).
    const r2 = await runJob('billing.subscription-expiry', { asOf: '2029-05-01', tenantId: t.id });
    expect(r2.summary.expired).toBe(1);
    const cv2 = await configVersion(t.id);
    expect(cv2).toBeGreaterThan(cv1);
    await post(`/tenants/${t.id}/subscription/renew`, { reason: 'Customer paid' }).expect(200);
    expect(await configVersion(t.id)).toBeGreaterThan(cv2);
  });

  it('C-M3: reactivating an EXPIRED organization needs a current subscription (data flag on the transition)', async () => {
    const t = await onboard({ subscription: { trial: true, trialDays: 3, startDate: '2029-06-01' } });
    await runJob('billing.subscription-expiry', { asOf: '2029-06-04', tenantId: t.id });
    expect((await get(`/tenants/${t.id}`).expect(200)).body.data.status).toBe('EXPIRED');
    const r = await post(`/tenants/${t.id}/status`, { status: 'ACTIVE', reason: 'Reactivate please' }).expect(409);
    expect(r.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { reason: 'NO_CURRENT_SUBSCRIPTION' } });
    const tr = await get('/tenant-status-transitions').expect(200);
    expect(
      tr.body.data.find(
        (x: { fromStatus: string; toStatus: string }) => x.fromStatus === 'EXPIRED' && x.toStatus === 'ACTIVE',
      ),
    ).toMatchObject({ requiresActiveSubscription: true });
  });

  it('C-H3: IMMEDIATE refuses a cycle change and re-prices the current period on the new plan', async () => {
    const t = await onboard();
    const before = await sub(t.id);
    const cyc = await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: 'PROFESSIONAL',
      billingCycle: 'YEARLY',
      effective: 'IMMEDIATE',
      reason: 'Upgrade now',
    }).expect(400);
    expect(cyc.body.error.details[0].path).toBe('billingCycle');
    await post(`/tenants/${t.id}/subscription/change-plan`, {
      planKey: 'PROFESSIONAL',
      effective: 'IMMEDIATE',
      reason: 'Upgrade now',
    }).expect(200);
    const after = await sub(t.id);
    expect(after.planKey).toBe('PROFESSIONAL');
    expect(Number(after.priceAmount)).toBeGreaterThan(Number(before.priceAmount));
    expect(after.currency).toBe(before.currency);
  });

  it('C-M9: a plan price list that leaves an organization without a price is refused', async () => {
    const plans = (await get('/plans').expect(200)).body.data as { id: string; key: string }[];
    const growth = plans.find((p) => p.key === 'GROWTH')!;
    await onboard();
    const r = await h
      .http()
      .patch(`${api}/platform/plans/${growth.id}`)
      .set(sa.headers)
      .send({
        prices: [{ billingCycle: 'YEARLY', minLevels: 1, maxLevels: null, amount: '100', currency: 'INR' }],
        reason: 'Drop monthly prices',
      })
      .expect(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(r.body.error.details)).toContain('MONTHLY');
  });

  it('attachAddon: parallel attaches of the same add-on sum the quantity on one ACTIVE row', async () => {
    const t = await onboard();
    const rs = await Promise.all(
      [1, 2, 3].map(() =>
        post(`/tenants/${t.id}/subscription/addons`, { addonKey: 'EXTRA_USERS_10', quantity: 1, reason: 'More staff' }),
      ),
    );
    // Optimistic version check: a concurrent attach may be refused with a retryable 409 VERSION_CONFLICT.
    const ok = rs.filter((r) => r.status === 200).length;
    for (const r of rs.filter((x) => x.status !== 200)) {
      expect(r.status).toBe(409);
      expect(r.body.error.details.reason).toBe('VERSION_CONFLICT');
    }
    const rows = await h.owner.tenantSubscriptionAddon.findMany({ where: { tenantId: t.id, status: 'ACTIVE' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.quantity).toBe(ok);
  });

  it('support access: one open grant per platform user and organization (second → 409 CONFLICT)', async () => {
    const t = await onboard();
    const g = await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      reason: 'Ticket 501: first look',
    }).expect(200);
    const dup = await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      reason: 'Ticket 502: second look',
    }).expect(409);
    expect(dup.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'ACTIVE_GRANT_EXISTS' } });
    await post(`/tenants/${t.id}/support-access/${g.body.data.id}/revoke`, { reason: 'Ticket closed' }).expect(200);
    await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      reason: 'Ticket 503: after revoke',
    }).expect(200);
  });

  it('S-M7: PLATFORM_SUPPORT reads aggregates but not one organization outside the support views', async () => {
    const t = await onboard();
    await get('/dashboard', support).expect(200);
    await get('/plans', support).expect(200);
    await get('/tenants', support).expect(200);
    for (const p of [
      `/tenants/${t.id}`,
      `/tenants/${t.id}/subscription`,
      `/tenants/${t.id}/payments`,
      `/tenants/${t.id}/entitlements`,
      '/renewal-reminders',
    ]) {
      expect((await get(p, support)).status, p).toBe(403);
    }
  });
});
