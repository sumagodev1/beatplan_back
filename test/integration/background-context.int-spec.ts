import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { RequestContext, type RequestContextStore } from '../../src/common/context/request-context.js';
import { AppError } from '../../src/common/errors/app-error.js';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { SubscriptionsService } from '../../src/saas/subscriptions.service.js';
import { createHarness, describeDb, type Harness, platformLogin, wizardPayload } from '../support/harness.js';

const api = '/api/v1/platform';

/** Work that a request only starts goes on for other organizations: nothing of that request may be found there. */
describeDb('Background work does not keep the context of the request that started it', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('a job started by hand: the audit of the organization has no IP address and browser of the platform user', async () => {
    const sa = await platformLogin(h);
    const post = (path: string, body: object) =>
      h
        .http()
        .post(`${api}${path}`)
        .set({ ...sa.headers, 'User-Agent': 'browser of the platform user' })
        .send(body);
    const payload = wizardPayload({ subscription: { startDate: '2029-01-01' } });
    const tenantId = (await post('/tenants', payload).expect(200)).body.data.tenant.id as string;
    const before = (await h.owner.platformAuditLog.findMany({ where: { tenantId } })).map((r) => r.id);
    const own = { where: { tenantId } };
    const seen = (await h.owner.auditLog.findMany(own)).map((r) => r.id);

    const job = 'billing.subscription-expiry';
    const r = await post(`/jobs/${job}/run`, { asOf: '2031-02-01', tenantId, reason: 'By hand' }).expect(200);
    const run = { where: { id: r.body.data.id as string } };
    await vi.waitFor(async () => {
      expect((await h.owner.platformJobRun.findUniqueOrThrow(run)).status).toBe('SUCCEEDED');
    }, 20_000);

    const platform = await h.owner.platformAuditLog.findMany({ where: { tenantId, id: { notIn: before } } });
    const byJob = [
      ...(await h.owner.auditLog.findMany({ where: { tenantId, id: { notIn: seen } } })),
      ...platform.filter((x) => x.action !== 'platform.job.run'),
    ];
    expect(byJob.length).toBeGreaterThan(0);
    expect(byJob.map((x) => [x.action, x.ip, x.userAgent, x.requestId])).toEqual(
      byJob.map((x) => [x.action, null, null, null]),
    );
    // who started it is still known, where it belongs
    const start = platform.find((x) => x.action === 'platform.job.run');
    expect(start).toMatchObject({ userAgent: 'browser of the platform user', after: { runId: run.where.id } });
  });

  it('a renewal that failed in a job started by hand names the person who started it', async () => {
    const sa = await platformLogin(h);
    const payload = wizardPayload({ subscription: { startDate: '2029-01-01' } });
    const made = await h.http().post(`${api}/tenants`).set(sa.headers).send(payload).expect(200);
    const tenantId = made.body.data.tenant.id as string;
    await h.owner.tenantSubscription.updateMany({
      where: { tenantId },
      data: { paymentStatus: 'PAID', autoRenew: true },
    });
    const noPrice = vi
      .spyOn(h.app.get(SubscriptionsService), 'rolloverInTx')
      .mockRejectedValue(new AppError('VALIDATION_FAILED', 'No price'));
    const run = { asOf: '2031-02-01', tenantId, reason: 'By hand' };
    await h.http().post(`${api}/jobs/billing.subscription-expiry/run`).set(sa.headers).send(run).expect(200);
    const rows = (action: string) => h.owner.platformAuditLog.findMany({ where: { tenantId, action } });
    await vi.waitFor(async () => expect(await rows('platform.subscription.renewal_failed')).toHaveLength(1), 20_000);
    noPrice.mockRestore();
    const [failed] = await rows('platform.subscription.renewal_failed');
    const [started] = await rows('platform.job.run');
    expect(started!.actorPlatformUserId).toBeTruthy();
    expect(failed).toMatchObject({ actorPlatformUserId: started!.actorPlatformUserId, ip: null, userAgent: null });
  });

  it('imports: the job of the next organization is taken without the request that woke the runner', async () => {
    const imports = h.app.get(ImportRunner);
    const seen: unknown[] = [];
    const claim = vi.spyOn(imports as unknown as { claim: () => Promise<null> }, 'claim').mockImplementation(() => {
      seen.push(RequestContext.get());
      return Promise.resolve(null);
    });
    const requestOfA: RequestContextStore = { requestId: 'request-of-A', tenantId: randomUUID(), ip: '10.1.2.3' };
    RequestContext.run(requestOfA, () => {
      imports.kick(requestOfA.tenantId!, randomUUID());
      imports.kick(randomUUID(), randomUUID());
    });
    await imports.idle();
    claim.mockRestore();
    expect(seen).toEqual([undefined, undefined]);
  });
});
