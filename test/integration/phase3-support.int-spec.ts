import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { ConsoleNotificationAdapter } from '../../src/common/notify/console-notification.adapter.js';
import { NotificationAdapter } from '../../src/common/notify/notification.adapter.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  platformLogin,
  webOtpLogin,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 — support access, platform audit log, security events', () => {
  let h: Harness;
  let sa: SA;
  let support: SA;
  let viewer: SA;
  let app: PrismaClient;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    support = await platformLogin(h, ['PLATFORM_SUPPORT']);
    viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
    app = createPrismaClient(h.appUrl);
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  const get = (path: string, who: SA = sa) => h.http().get(`${api}/platform${path}`).set(who.headers);
  const post = (path: string, body: object = {}, who: SA = sa) =>
    h.http().post(`${api}/platform${path}`).set(who.headers).send(body);
  const onboard = async () => {
    const body = wizardPayload();
    const r = await post('/tenants', body).expect(200);
    return { id: r.body.data.tenant.id as string, code: body.company.code, contact: body.company.contactEmail };
  };

  it('support views need an active, unrevoked, unexpired grant for that organization; every view is audited', async () => {
    const t = await onboard();
    const other = await onboard();
    const none = await get(`/support/tenants/${t.id}/overview`, support).expect(403);
    expect(none.body.error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'SUPPORT_ACCESS_REQUIRED' } });
    // Even a Super Admin needs a grant to look inside an organization.
    await get(`/support/tenants/${t.id}/overview`).expect(403);
    await get(`/support/tenants/${t.id}/overview`, viewer).expect(403);

    const notifier = h.app.get<ConsoleNotificationAdapter>(NotificationAdapter);
    const sent = notifier.sent.length;
    const g = await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      durationMinutes: 30,
      reason: 'Ticket 4411: visits not syncing',
      ticketRef: 'T-4411',
    }).expect(200);
    expect(g.body.data).toMatchObject({
      platformUserId: support.id,
      scope: 'READ_ONLY',
      active: true,
      ticketRef: 'T-4411',
    });
    const minutes = (Date.parse(g.body.data.expiresAt) - Date.parse(g.body.data.startsAt)) / 60_000;
    expect(minutes).toBe(30);
    expect(notifier.sent.slice(sent)).toContainEqual(
      expect.objectContaining({ tenantId: t.id, to: t.contact, template: 'support_access.granted' }),
    );

    const ov = await get(`/support/tenants/${t.id}/overview`, support).expect(200);
    expect(ov.body.data).toMatchObject({ tenant: { id: t.id, code: t.code }, users: { total: 1 } });
    const users = await get(`/support/tenants/${t.id}/users`, support).expect(200);
    expect(users.body.data[0].mobileMasked).toBe('******0001');
    expect(users.body.data[0]).not.toHaveProperty('mobile');
    await get(`/support/tenants/${t.id}/audit-logs`, support).expect(200);
    // The grant is for one organization only.
    await get(`/support/tenants/${other.id}/overview`, support).expect(403);

    const viewed = await h.owner.platformAuditLog.count({
      where: { action: 'platform.support.viewed', tenantId: t.id, actorPlatformUserId: support.id },
    });
    expect(viewed).toBe(3);
    const tenantSide = await withTenantTx(app, t.id, (tx) =>
      tx.auditLog.count({ where: { action: 'support_access.viewed' } }),
    );
    expect(tenantSide).toBe(3);

    // Expired grants stop working.
    await h.owner.supportAccessGrant.update({
      where: { id: g.body.data.id },
      data: { startsAt: new Date(Date.now() - 7200_000), expiresAt: new Date(Date.now() - 60_000) },
    });
    await get(`/support/tenants/${t.id}/overview`, support).expect(403);
  });

  it('granting is Super-Admin-only, reason-required and only to eligible platform users', async () => {
    const t = await onboard();
    await post(`/tenants/${t.id}/support-access`, { reason: 'Support wants to look' }, support).expect(403);
    await post(`/tenants/${t.id}/support-access`, { reason: 'Viewer wants to look' }, viewer).expect(403);
    const short = await post(`/tenants/${t.id}/support-access`, { reason: 'short' }).expect(400);
    expect(short.body.error.code).toBe('VALIDATION_FAILED');
    await post(`/tenants/${t.id}/support-access`, { durationMinutes: 600, reason: 'Too long a window' }).expect(400);
    const notEligible = await post(`/tenants/${t.id}/support-access`, {
      platformUserId: viewer.id,
      reason: 'Viewer is not a support user',
    }).expect(400);
    expect(notEligible.body.error.details[0].path).toBe('platformUserId');
    // Default grantee is the caller.
    const self = await post(`/tenants/${t.id}/support-access`, { reason: 'Super Admin investigates a bug' }).expect(
      200,
    );
    expect(self.body.data.platformUserId).toBe(sa.id);
    expect(self.body.data.expiresAt).toBeDefined();
    await get(`/support/tenants/${t.id}/overview`).expect(200);
  });

  it('the Org Admin sees grants and revokes them immediately; RLS hides grants of other organizations', async () => {
    const t = await onboard();
    const g = await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      reason: 'Ticket 77: login issue',
    }).expect(200);
    await get(`/support/tenants/${t.id}/overview`, support).expect(200);

    const admin = await webOtpLogin(h, t.code, '9000000001');
    const list = await h.http().get(`${api}/admin/support-access`).set(admin.headers).expect(200);
    expect(list.body.data).toEqual([
      expect.objectContaining({ id: g.body.data.id, active: true, reason: 'Ticket 77: login issue' }),
    ]);
    const revoked = await h
      .http()
      .post(`${api}/admin/support-access/${g.body.data.id}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Issue solved, no longer needed' })
      .expect(200);
    expect(revoked.body.data).toMatchObject({ active: false, revokedByType: 'TENANT_USER' });
    await get(`/support/tenants/${t.id}/overview`, support).expect(403);
    const again = await h
      .http()
      .post(`${api}/admin/support-access/${g.body.data.id}/revoke`)
      .set(admin.headers)
      .send({ reason: 'Twice' })
      .expect(409);
    expect(again.body.error.code).toBe('INVALID_TRANSITION');

    const other = await onboard();
    const otherAdmin = await webOtpLogin(h, other.code, '9000000001');
    expect((await h.http().get(`${api}/admin/support-access`).set(otherAdmin.headers).expect(200)).body.data).toEqual(
      [],
    );
    await h
      .http()
      .post(`${api}/admin/support-access/${g.body.data.id}/revoke`)
      .set(otherAdmin.headers)
      .send({ reason: 'Not mine' })
      .expect(404);
    const leaked = await withTenantTx(app, other.id, (tx) =>
      tx.supportAccessGrant.count({ where: { tenantId: t.id } }),
    );
    expect(leaked).toBe(0);

    const platformList = await get(`/tenants/${t.id}/support-access`, viewer).expect(200);
    expect(platformList.body.pagination.total).toBe(1);
  });

  it('platform audit log and security events: filters, paging, read-only roles; release / maintenance history', async () => {
    const t = await onboard();
    const a = await get(`/audit-logs?tenantId=${t.id}&action=platform.tenant&pageSize=50`, viewer).expect(200);
    expect(a.body.data.map((r: { action: string }) => r.action)).toContain('platform.tenant.created');
    expect(a.body.data[0]).toMatchObject({ tenantId: t.id, actorPlatformUserId: sa.id, actorName: 'Test SA' });
    const paged1 = await get(`/audit-logs?pageSize=1`, viewer).expect(200);
    expect(paged1.body.data).toHaveLength(1);
    expect(paged1.body.pagination.total).toBeGreaterThan(1);
    const empty = await get(`/audit-logs?tenantId=${t.id}&from=2001-01-01&to=2001-01-02`).expect(200);
    expect(empty.body.data).toEqual([]);
    await get('/audit-logs?from=yesterday').expect(400);

    await h.owner.platformSecurityEvent.create({
      data: { platformUserId: sa.id, type: 'SUSPICIOUS_LOGIN', ip: '203.0.113.9' },
    });
    const ev = await get(`/security-events?type=SUSPICIOUS_LOGIN&platformUserId=${sa.id}`, viewer).expect(200);
    expect(ev.body.data).toEqual([
      expect.objectContaining({ type: 'SUSPICIOUS_LOGIN', platformUserId: sa.id, platformUserName: 'Test SA' }),
    ]);
    await get('/app-versions/history', viewer).expect(200);
    await get('/maintenance/history', viewer).expect(200);
    await h.http().get(`${api}/platform/audit-logs`).set({ Authorization: 'Bearer nope' }).expect(401);
  });
});
