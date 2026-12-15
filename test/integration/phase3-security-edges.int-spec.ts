/**
 * Phase 3 test-engineer — security edges against real PostgreSQL:
 *  - PLATFORM_VIEWER and PLATFORM_SUPPORT are refused (403 FORBIDDEN) on EVERY platform write route; the list is read
 *    from the live router (so a new route is swept automatically) and cross-checked with docs/openapi.json;
 *  - support access: Super Admin revoke and expiry take effect on the very next request on every support view;
 *    a deactivated grantee loses access at once; grants never cross organizations;
 *  - every new organization table is FORCE-RLS isolated with real data in both tenants (read, update, insert);
 *    append-only tables refuse UPDATE / DELETE even inside the own tenant;
 *  - path-ID mismatches (a child row of organization A addressed under organization B) → 404, nothing changed.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  webOtpLogin,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

/** Self-service platform auth routes every platform user may call for their own account. */
const SELF_SERVICE = /^\/api\/v1\/platform\/auth\//;

function liveRoutes(h: Harness): { method: string; path: string }[] {
  const express = h.app.getHttpAdapter().getInstance() as {
    router?: { stack: unknown[] };
    _router?: { stack: unknown[] };
  };
  const stack = (express.router ?? express._router)?.stack ?? [];
  const out: { method: string; path: string }[] = [];
  for (const layer of stack as { route?: { path: string; methods: Record<string, boolean> } }[]) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: layer.route.path });
  }
  return out;
}

describeDb('Phase 3 edges — read-only roles, support access, cross-tenant isolation', () => {
  let h: Harness;
  let sa: SA;
  let viewer: SA;
  let support: SA;
  let app: PrismaClient;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
    support = await platformLogin(h, ['PLATFORM_SUPPORT']);
    app = createPrismaClient(h.appUrl);
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  const get = (path: string, who: SA = sa) => h.http().get(`${api}/platform${path}`).set(who.headers);
  const post = (path: string, body: object = {}, who: SA = sa) =>
    h.http().post(`${api}/platform${path}`).set(who.headers).send(body);
  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const body = wizardPayload(over);
    const r = await post('/tenants', body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { id: r.body.data.tenant.id as string, code: body.company.code };
  };

  it('viewer and support roles get 403 FORBIDDEN on every platform write route, and nothing changes', async () => {
    const t = await onboard({ subscription: { planKey: 'ENTERPRISE' } });
    const routes = liveRoutes(h).filter(
      (r) =>
        r.path.startsWith('/api/v1/platform/') &&
        r.method !== 'GET' &&
        r.method !== 'HEAD' &&
        !SELF_SERVICE.test(r.path),
    );
    // The live router and the published contract agree on the platform write surface.
    const spec = JSON.parse(readFileSync(new URL('../../docs/openapi.json', import.meta.url), 'utf8')) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const fromSpec = Object.entries(spec.paths)
      .flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p.replace(/\{(\w+)\}/g, ':$1')}`))
      .filter((k) => k.includes(' /api/v1/platform/') && !k.startsWith('GET') && !/\/platform\/auth\//.test(k))
      .sort();
    expect(routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(fromSpec);
    expect(routes.length).toBeGreaterThanOrEqual(35);

    const before = await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } });
    const audits = await h.owner.platformAuditLog.count();
    for (const who of [viewer, support]) {
      for (const r of routes) {
        const path = r.path
          .replace(':id', t.id)
          .replace(':key', 'billing.subscription-expiry')
          .replace(':version', '1')
          .replace(/:\w+/g, randomUUID());
        const res = await h
          .http()
          [r.method.toLowerCase() as 'post' | 'put' | 'patch' | 'delete'](path)
          .set(who.headers)
          .send({ reason: 'Read-only role tries to write', status: 'SUSPENDED' });
        expect(res.status, `${who.email} ${r.method} ${path}`).toBe(403);
        expect(res.body.error.code, `${r.method} ${path}`).toBe('FORBIDDEN');
      }
    }
    const after = await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } });
    expect(after).toMatchObject({ status: before.status, configVersion: before.configVersion });
    expect(await h.owner.platformAuditLog.count()).toBe(audits);
  });

  it('support views: Super Admin revoke and expiry take effect on the very next request, on every view', async () => {
    const t = await onboard();
    const views = ['overview', 'users', 'audit-logs'];
    const allViews = async (who: SA) =>
      Promise.all(views.map((v) => get(`/support/tenants/${t.id}/${v}`, who).then((r) => r.status)));

    const g = await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      durationMinutes: 15,
      reason: 'Ticket 9001: sync stuck',
    }).expect(200);
    expect(await allViews(support)).toEqual([200, 200, 200]);
    const revoked = await post(`/tenants/${t.id}/support-access/${g.body.data.id}/revoke`, {
      reason: 'Done with the ticket',
    }).expect(200);
    expect(revoked.body.data).toMatchObject({ active: false, revokedByType: 'PLATFORM_USER' });
    expect(await allViews(support)).toEqual([403, 403, 403]);
    const r = await get(`/support/tenants/${t.id}/overview`, support).expect(403);
    expect(r.body.error.details.reason).toBe('SUPPORT_ACCESS_REQUIRED');
    // Revoked twice → 409; the organization audit has the revoke with the reason.
    expect(
      (await post(`/tenants/${t.id}/support-access/${g.body.data.id}/revoke`, { reason: 'Again please' }).expect(409))
        .body.error.code,
    ).toBe('INVALID_TRANSITION');
    const orgAudit = await withTenantTx(app, t.id, (tx) =>
      tx.auditLog.findFirst({ where: { action: 'support_access.revoked' } }),
    );
    expect(orgAudit?.reason).toBe('Done with the ticket');

    // Expiry: a grant that ends in ~1.5 s works now and is refused right after.
    const g2 = await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      durationMinutes: 15,
      reason: 'Ticket 9002: second look',
    }).expect(200);
    await h.owner.supportAccessGrant.update({
      where: { id: g2.body.data.id },
      data: { expiresAt: new Date(Date.now() + 1500) },
    });
    expect(await allViews(support)).toEqual([200, 200, 200]);
    await new Promise((res) => setTimeout(res, 1700));
    expect(await allViews(support)).toEqual([403, 403, 403]);
    const listed = await get(`/tenants/${t.id}/support-access`).expect(200);
    expect(listed.body.data.find((x: { id: string }) => x.id === g2.body.data.id)).toMatchObject({ active: false });

    // A grant that has not started yet does not work either.
    const g3 = await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      reason: 'Ticket 9003: scheduled look',
    }).expect(200);
    await h.owner.supportAccessGrant.update({
      where: { id: g3.body.data.id },
      data: { startsAt: new Date(Date.now() + 3600_000), expiresAt: new Date(Date.now() + 7200_000) },
    });
    expect(await allViews(support)).toEqual([403, 403, 403]);
  });

  it('a deactivated grantee loses support access at once; a grant for one user never serves another', async () => {
    const t = await onboard();
    const other = await platformLogin(h, ['PLATFORM_SUPPORT']);
    await post(`/tenants/${t.id}/support-access`, {
      platformUserId: support.id,
      reason: 'Ticket 77: grant for one',
    }).expect(200);
    await get(`/support/tenants/${t.id}/overview`, support).expect(200);
    await get(`/support/tenants/${t.id}/overview`, other).expect(403);

    const temp = await platformLogin(h, ['PLATFORM_SUPPORT']);
    await post(`/tenants/${t.id}/support-access`, {
      platformUserId: temp.id,
      reason: 'Ticket 78: temp support',
    }).expect(200);
    await get(`/support/tenants/${t.id}/users`, temp).expect(200);
    await h.owner.platformUser.update({ where: { id: temp.id }, data: { status: 'INACTIVE' } });
    const denied = await get(`/support/tenants/${t.id}/users`, temp);
    expect([401, 403]).toContain(denied.status);
    // Role removed (support → viewer) while a grant is active → views refused.
    const demoted = await platformLogin(h, ['PLATFORM_SUPPORT']);
    await post(`/tenants/${t.id}/support-access`, {
      platformUserId: demoted.id,
      reason: 'Ticket 79: demote test',
    }).expect(200);
    await h.owner.platformUser.update({ where: { id: demoted.id }, data: { roleKeys: ['PLATFORM_VIEWER'] } });
    expect((await get(`/support/tenants/${t.id}/overview`, demoted)).status).toBe(403);
  });

  it('every Phase 3 organization table is FORCE-RLS isolated with data on both sides; append-only tables stay append-only', async () => {
    const A = await onboard({ subscription: { planKey: 'ENTERPRISE' } });
    const B = await onboard({ subscription: { planKey: 'ENTERPRISE' } });
    for (const T of [A, B]) {
      await post(`/tenants/${T.id}/subscription/addons`, { addonKey: 'GPS_TRACKING', reason: 'Pilot' }).expect(200);
      await post(`/tenants/${T.id}/payments`, {
        amount: '10',
        paidOn: '2026-12-01',
        method: 'UPI',
        reason: 'Paid',
      }).expect(200);
      await h
        .http()
        .put(`${api}/platform/tenants/${T.id}/entitlements/overrides`)
        .set(sa.headers)
        .send({ overrides: [{ featureKey: 'max_users', limitValue: 500 }], reason: 'Override' })
        .expect(200);
      await h
        .http()
        .put(`${api}/platform/tenants/${T.id}/quotas`)
        .set(sa.headers)
        .send({ quotas: [{ treeKey: 'ORG_REPORTING', levelOrder: 2, maxUsersInLevel: 10 }], reason: 'Quota' })
        .expect(200);
      await post(`/tenants/${T.id}/support-access`, { platformUserId: support.id, reason: 'Ticket RLS check' }).expect(
        200,
      );
      await post(`/tenants/${T.id}/status`, { status: 'ACTIVE', reason: 'go' }); // may be INVALID (already ACTIVE)
      const admin = await webOtpLogin(h, T.code, '9000000001');
      const rlsUser = await h
        .http()
        .post(`${api}/admin/users`)
        .set(admin.headers)
        .send({ employeeCode: 'RLS-1', name: 'RLS user', mobile: '9100000001', roleKeys: ['FIELD_EMPLOYEE'] })
        .expect(200);
      // interim_user_levels is read-only history since Phase 5 (the API no longer writes it): a row per tenant.
      await h.owner.interimUserLevel.create({
        data: { tenantId: T.id, userId: rlsUser.body.data.id, treeKey: 'ORG_REPORTING', levelOrder: 2 },
      });
      await h.owner.usageDaily.create({
        data: {
          tenantId: T.id,
          date: new Date('2026-12-01T00:00:00Z'),
          activeUsersPeriod: 1,
          activeUsersDay: 1,
          totalUsers: 2,
          enabledUsers: 2,
          activeSessions: 1,
          activeDevices: 0,
          hierarchyDepth: 2,
          syncOperations: 0,
          periodStart: new Date('2026-12-01T00:00:00Z'),
        },
      });
      await h.owner.renewalReminder.create({
        data: {
          tenantId: T.id,
          subscriptionId: (await h.owner.tenantSubscription.findFirstOrThrow({ where: { tenantId: T.id } })).id,
          periodEnd: new Date('2027-01-31T00:00:00Z'),
          daysBefore: 30,
          dueOn: new Date('2027-01-01T00:00:00Z'),
          status: 'SENT',
        },
      });
    }
    const TABLES = [
      'tenant_status_history',
      'tenant_subscriptions',
      'subscription_history',
      'tenant_entitlement_overrides',
      'entitlement_history',
      'tenant_hierarchy_quotas',
      'tenant_config_snapshots',
      'tenant_subscription_addons',
      'subscription_payments',
      'renewal_reminders',
      'usage_daily',
      'support_access_grants',
      'interim_user_levels',
    ];
    const forced = await h.owner.$queryRawUnsafe<{ relname: string }[]>(
      `SELECT relname FROM pg_class WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity`,
      TABLES,
    );
    expect(forced.map((r) => r.relname).sort()).toEqual([...TABLES].sort());

    for (const table of TABLES) {
      const [own, foreign, all] = await withTenantTx(app, A.id, async (tx) => [
        Number(
          (
            await tx.$queryRawUnsafe<{ n: bigint }[]>(
              `SELECT count(*) n FROM ${table} WHERE tenant_id = $1::uuid`,
              A.id,
            )
          )[0]!.n,
        ),
        Number(
          (
            await tx.$queryRawUnsafe<{ n: bigint }[]>(
              `SELECT count(*) n FROM ${table} WHERE tenant_id = $1::uuid`,
              B.id,
            )
          )[0]!.n,
        ),
        Number(
          (
            await tx.$queryRawUnsafe<{ n: bigint }[]>(
              `SELECT count(*) n FROM ${table} WHERE tenant_id <> $1::uuid`,
              A.id,
            )
          )[0]!.n,
        ),
      ]);
      expect(own, `${table}: A sees its own rows`).toBeGreaterThan(0);
      expect(foreign, `${table}: A sees B's rows`).toBe(0);
      expect(all, `${table}: A sees any foreign rows`).toBe(0);
      // B's rows survive any UPDATE attempted from A's context (RLS filters them; append-only tables refuse outright).
      const n = await withTenantTx(app, A.id, (tx) =>
        tx.$executeRawUnsafe(`UPDATE ${table} SET tenant_id = tenant_id WHERE tenant_id = $1::uuid`, B.id),
      ).catch(() => 0);
      expect(n, `${table}: rows of B updated from A`).toBe(0);
      // Moving an own row to B is refused by WITH CHECK (or by the append-only grant).
      await expect(
        withTenantTx(app, A.id, (tx) =>
          tx.$executeRawUnsafe(`UPDATE ${table} SET tenant_id = $2::uuid WHERE tenant_id = $1::uuid`, A.id, B.id),
        ),
        table,
      ).rejects.toThrow();
      // No context → nothing visible.
      expect(Number((await app.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) n FROM ${table}`))[0]!.n), table).toBe(
        0,
      );
    }
    for (const table of [
      'tenant_status_history',
      'subscription_history',
      'entitlement_history',
      'tenant_config_snapshots',
      'subscription_payments',
    ]) {
      await expect(
        withTenantTx(app, A.id, (tx) => tx.$executeRawUnsafe(`UPDATE ${table} SET tenant_id = tenant_id`)),
        `${table} UPDATE`,
      ).rejects.toThrow();
      await expect(
        withTenantTx(app, A.id, (tx) => tx.$executeRawUnsafe(`DELETE FROM ${table}`)),
        `${table} DELETE`,
      ).rejects.toThrow();
    }
  });

  it('a child row of organization A addressed under organization B → 404, and nothing changes', async () => {
    const A = await onboard({ subscription: { planKey: 'ENTERPRISE' } });
    const B = await onboard({ subscription: { planKey: 'ENTERPRISE' } });
    const addon = await post(`/tenants/${A.id}/subscription/addons`, {
      addonKey: 'GPS_TRACKING',
      reason: 'A add-on',
    }).expect(200);
    const addonRowId = addon.body.data.addons[0].id as string;
    const dom = await post(`/tenants/${A.id}/domains`, {
      domain: `a-${randomUUID().slice(0, 6)}.example.com`,
      reason: 'A',
    }).expect(200);
    const grant = await post(`/tenants/${A.id}/support-access`, {
      platformUserId: support.id,
      reason: 'Grant for A only',
    }).expect(200);

    for (const [path, body] of [
      [`/tenants/${B.id}/subscription/addons/${addonRowId}/remove`, { reason: 'Cross-tenant', force: true }],
      [`/tenants/${B.id}/domains/${dom.body.data.id}/verify`, {}],
      [`/tenants/${B.id}/domains/${dom.body.data.id}/remove`, { reason: 'Cross-tenant' }],
      [`/tenants/${B.id}/support-access/${grant.body.data.id}/revoke`, { reason: 'Cross-tenant' }],
    ] as const) {
      const r = await post(path, body);
      expect(r.status, path).toBe(404);
      expect(r.body.error.code).toBe('NOT_FOUND');
    }
    expect((await h.owner.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: addonRowId } })).status).toBe(
      'ACTIVE',
    );
    expect((await h.owner.tenantDomain.findUniqueOrThrow({ where: { id: dom.body.data.id } })).status).toBe('PENDING');
    expect(
      (await h.owner.supportAccessGrant.findUniqueOrThrow({ where: { id: grant.body.data.id } })).revokedAt,
    ).toBeNull();
    // A's support grant does not open B's views.
    await get(`/support/tenants/${B.id}/overview`, support).expect(403);
    // B's domain list does not show A's domain; B's add-on list does not show A's row.
    expect((await get(`/tenants/${B.id}/domains`).expect(200)).body.data).toEqual([]);
    expect(
      (await get(`/tenants/${B.id}/subscription`).expect(200)).body.data.addons.map((a: { id: string }) => a.id),
    ).not.toContain(addonRowId);
  });

  it('Org Admin endpoints never show another organization (users, entitlements, support grants)', async () => {
    const A = await onboard();
    const B = await onboard();
    const adminA = await webOtpLogin(h, A.code, '9000000001');
    const adminB = await webOtpLogin(h, B.code, '9000000001');
    await h
      .http()
      .post(`${api}/admin/users`)
      .set(adminA.headers)
      .send({ employeeCode: 'ONLY-A', name: 'Only in A', mobile: '9100000099', roleKeys: ['FIELD_EMPLOYEE'] })
      .expect(200);
    const listB = await h.http().get(`${api}/admin/users?search=ONLY`).set(adminB.headers).expect(200);
    expect(listB.body.data).toEqual([]);
    const entB = await h.http().get(`${api}/admin/entitlements`).set(adminB.headers).expect(200);
    expect(entB.body.data.tenantId).toBe(B.id);
    expect(entB.body.data.usage.totalUsers).toBe(1);
    // A field user token of another org is refused on the admin routes.
    const T = await seedTestTenant(h, 'XAD');
    const field = await login(h, T.code);
    await h.http().get(`${api}/admin/entitlements`).set(field.headers).expect(403);
  });
});
