import { randomUUID } from 'node:crypto';
import { ORG_ADMIN_PERMISSIONS, seedPlatformCatalogue, SYSTEM_ROLES } from '../../prisma/seed-catalogue.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { ConsoleNotificationAdapter } from '../../src/common/notify/console-notification.adapter.js';
import { NotificationAdapter } from '../../src/common/notify/notification.adapter.js';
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

describeDb('Phase 3 — organizations: onboarding wizard, lifecycle state machine, templates', () => {
  let h: Harness;
  let sa: SA;
  let app: PrismaClient;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    app = createPrismaClient(h.appUrl);
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  const onboard = (body: unknown, key?: string) => {
    const r = h.http().post(`${api}/platform/tenants`).set(sa.headers);
    if (key) r.set('Idempotency-Key', key);
    return r.send(body as object);
  };

  it('after an upgrade seed, a new organization gets the current system role permissions', async () => {
    const owner = createPrismaClient(process.env.TEST_DATABASE_URL!);
    try {
      // An older release: unedited template (version 1) with short role permission lists.
      const t = await owner.tenantTemplate.findUniqueOrThrow({ where: { key: 'STANDARD' } });
      const bundle = t.bundle as { roles: { key: string; permissionKeys: string[] }[] };
      const roles = bundle.roles.map((r) => ({ ...r, permissionKeys: r.permissionKeys.slice(0, 4) }));
      await owner.tenantTemplate.update({
        where: { key: 'STANDARD' },
        data: { version: 1, bundle: { ...bundle, roles } as never },
      });
      await seedPlatformCatalogue(owner);

      const r = await onboard(wizardPayload()).expect(200);
      const created = await withTenantTx(app, r.body.data.tenant.id as string, (tx) =>
        tx.role.findMany({ select: { key: true, permissionKeys: true } }),
      );
      const byKey = new Map(created.map((x) => [x.key, x.permissionKeys]));
      expect(byKey.get('ORG_ADMIN')).toEqual([...ORG_ADMIN_PERMISSIONS].sort());
      for (const role of SYSTEM_ROLES) expect(byKey.get(role.key)).toEqual([...role.permissionKeys].sort());
      // security audit L8: the role sync left a platform audit row; a second seed changes nothing
      const synced = await owner.platformAuditLog.findMany({
        where: { action: 'template.roles_synced', entityId: t.id },
      });
      expect(synced.length).toBeGreaterThanOrEqual(1);
      const t2 = await owner.tenantTemplate.findUniqueOrThrow({ where: { key: 'STANDARD' } });
      await seedPlatformCatalogue(owner);
      expect((await owner.tenantTemplate.findUniqueOrThrow({ where: { key: 'STANDARD' } })).updatedAt).toEqual(
        t2.updatedAt,
      );
      expect(await owner.platformAuditLog.count({ where: { action: 'template.roles_synced', entityId: t.id } })).toBe(
        synced.length,
      );
      // an edit saved by a Super Admin while the seed runs (version raised after the seed read it) is never overwritten
      await owner.tenantTemplate.update({
        where: { key: 'STANDARD' },
        data: { version: 1, bundle: { ...bundle, roles } as never },
      });
      const read = await owner.tenantTemplate.findUniqueOrThrow({ where: { key: 'STANDARD' } });
      const racing = owner.$extends({
        query: {
          tenantTemplate: {
            async updateMany({ args, query }) {
              // the Super Admin's save lands between the seed's read and its write
              await owner.tenantTemplate.update({ where: { key: 'STANDARD' }, data: { version: 2, name: read.name } });
              return query(args);
            },
          },
        },
      });
      await seedPlatformCatalogue(racing as unknown as PrismaClient);
      const after = await owner.tenantTemplate.findUniqueOrThrow({ where: { key: 'STANDARD' } });
      expect(after.version).toBe(2);
      expect((after.bundle as { roles: { permissionKeys: string[] }[] }).roles[0]!.permissionKeys).toHaveLength(4);
      // back to the current template for the rest of the file
      await owner.tenantTemplate.update({ where: { key: 'STANDARD' }, data: { version: 1 } });
      await seedPlatformCatalogue(owner);
    } finally {
      await owner.$disconnect();
    }
  });

  it('the wizard creates a usable organization in one request (template, admin, subscription, snapshot, audit)', async () => {
    const body = wizardPayload({
      subscription: { levelQuotas: [{ treeKey: 'ORG_REPORTING', levelOrder: 2, maxUsersInLevel: 5 }] },
    });
    const r = await onboard(body).expect(200);
    const d = r.body.data;
    expect(d.tenant).toMatchObject({
      code: body.company.code,
      status: 'ACTIVE',
      configVersion: 1,
      templateKey: 'STANDARD',
      codeEditable: false,
      maxHierarchyLevels: 5,
      branding: { primaryColor: '#123456', secondaryColor: null, logoUrl: null, appName: null },
      subscription: { planKey: 'GROWTH', status: 'ACTIVE', billingCycle: 'MONTHLY', paymentStatus: 'PENDING' },
    });
    expect(d.tenant.subscription.priceAmount).toMatch(/^\d+\.\d{2}$/);
    expect(d.tenant.allowedTransitions.map((t: { toStatus: string }) => t.toStatus).sort()).toEqual([
      'ARCHIVED',
      'EXPIRED',
      'SUSPENDED',
    ]);
    expect(d.admin).toMatchObject({ email: body.admin.email, mobile: '9000000001', roleKey: 'ORG_ADMIN' });
    expect(d.invitation).toEqual({ status: 'SENT', channel: 'EMAIL' });
    const notifier = h.app.get<ConsoleNotificationAdapter>(NotificationAdapter);
    expect(notifier.sent.at(-1)).toMatchObject({ template: 'tenant.admin_invitation', to: body.admin.email });

    const tenantId = d.tenant.id as string;
    const rows = await withTenantTx(h.owner, tenantId, async (tx) => ({
      roles: await tx.role.findMany({ where: { tenantId } }),
      terms: await tx.tenantTerminology.count({ where: { tenantId } }),
      masters: await tx.masterList.count({ where: { tenantId } }),
      workflows: await tx.workflowDefinition.count({ where: { tenantId, isPublished: true } }),
      history: await tx.tenantStatusHistory.findMany({ where: { tenantId } }),
      snapshots: await tx.tenantConfigSnapshot.findMany({ where: { tenantId } }),
      quotas: await tx.tenantHierarchyQuota.findMany({ where: { tenantId } }),
      audit: await tx.auditLog.findMany({ where: { tenantId, action: 'tenant.created' } }),
      outbox: await tx.outboxEvent.count({ where: { tenantId, eventType: 'tenant.created' } }),
    }));
    expect(rows.roles.map((x) => x.key).sort()).toEqual(['FIELD_EMPLOYEE', 'MANAGER', 'ORG_ADMIN']);
    expect(rows.terms).toBeGreaterThan(0);
    expect(rows.masters).toBeGreaterThan(0);
    expect(rows.workflows).toBe(11); // visit + the five Phase 6 default workflows + plan + issue + target (Phase 8) + attendance_correction + leave_request (Phase 9)
    expect(rows.history).toMatchObject([
      { fromStatus: null, toStatus: 'ACTIVE', action: 'create', actorType: 'PLATFORM_USER' },
    ]);
    expect(rows.snapshots).toMatchObject([{ configVersion: 1, changeType: 'onboarding' }]);
    expect(rows.quotas).toMatchObject([
      { treeKey: 'ORG_REPORTING', levelOrder: 2, levelName: 'Region', maxUsersInLevel: 5 },
    ]);
    expect(rows.audit).toHaveLength(1);
    expect(rows.outbox).toBe(1);
    const pAudit = await h.owner.platformAuditLog.findFirst({
      where: { action: 'platform.tenant.created', entityId: tenantId },
    });
    expect(pAudit).toMatchObject({ actorPlatformUserId: sa.id, reason: 'New customer signed' });

    // The first admin can sign in on the web right away (OTP) and reach the admin area.
    const admin = await webOtpLogin(h, body.company.code, '9000000001');
    const me = await h.http().get(`${api}/auth/me`).set(admin.headers).expect(200);
    expect(me.body.data.roles.map((x: { key: string }) => x.key)).toEqual(['ORG_ADMIN']);
    await h.http().get(`${api}/admin/devices`).set(admin.headers).expect(200);
  });

  it('a trial organization starts in TRIAL with a trial subscription (no price, no payment due)', async () => {
    const body = wizardPayload({ subscription: { trial: true, trialDays: 10, startDate: '2026-12-01' } });
    const r = await onboard(body).expect(200);
    expect(r.body.data.tenant).toMatchObject({
      status: 'TRIAL',
      codeEditable: true,
      activatedAt: null,
      subscription: {
        status: 'TRIAL',
        startDate: '2026-12-01',
        endDate: '2026-12-10',
        trialEndsOn: '2026-12-10',
        priceAmount: null,
        paymentStatus: 'NOT_REQUIRED',
      },
    });
  });

  it('onboarding is idempotent with Idempotency-Key; a reused key with another body → CONFLICT; same code → DUPLICATE', async () => {
    const body = wizardPayload();
    const key = `onb-${randomUUID()}`;
    const first = await onboard(body, key).expect(200);
    const again = await onboard(body, key).expect(200);
    expect(again.body.data.tenant.id).toBe(first.body.data.tenant.id);
    expect(await h.owner.tenant.count({ where: { code: body.company.code } })).toBe(1);
    const other = await onboard({ ...body, reason: 'different' }, key).expect(409);
    expect(other.body.error.code).toBe('CONFLICT');
    const dup = await onboard(body).expect(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'company.code' } });
  });

  it('onboarding is all-or-nothing: a failure inside the transaction leaves no organization behind', async () => {
    const tpl = await h.http().get(`${api}/platform/templates/STANDARD`).set(sa.headers).expect(200);
    const bundle = tpl.body.data.bundle;
    const key = `BROKEN_${randomUUID().slice(0, 6).toUpperCase()}`;
    // Duplicate terminology key → unique violation half-way through the onboarding transaction.
    const broken = { ...bundle, terminology: [...bundle.terminology, bundle.terminology[0]] };
    await h
      .http()
      .post(`${api}/platform/templates`)
      .set(sa.headers)
      .send({ key, name: 'Broken', bundle: broken, reason: 'test' })
      .expect(200);
    const body = wizardPayload({ templateKey: key });
    const r = await onboard(body).expect(409);
    expect(r.body.error.code).toBe('DUPLICATE');
    expect(await h.owner.tenant.count({ where: { code: body.company.code } })).toBe(0);
    expect(await h.owner.user.count({ where: { mobile: body.admin.mobile, email: body.admin.email } })).toBe(0);
  });

  it('wizard validation: unknown plan / template / module, missing price, level beyond depth', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [wizardPayload({ subscription: { planKey: 'NOPE' } }), 'VALIDATION_FAILED'],
      [wizardPayload({ templateKey: 'NOPE' }), 'VALIDATION_FAILED'],
      [wizardPayload({ modules: ['visits', 'teleportation'] }), 'VALIDATION_FAILED'],
      [wizardPayload({ company: { timezone: 'Mars/Olympus' } }), 'VALIDATION_FAILED'],
      [
        wizardPayload({ subscription: { levelQuotas: [{ treeKey: 'ORG_REPORTING', levelOrder: 9 }] } }),
        'HIERARCHY_LIMIT_EXCEEDED',
      ],
    ];
    for (const [body, code] of cases) {
      const r = await onboard(body);
      expect(r.body.error?.code, JSON.stringify(body).slice(0, 80)).toBe(code);
    }
  });

  it('invitation failure never breaks onboarding; the admin is usable and the invite can be re-sent', async () => {
    const notifier = h.app.get<ConsoleNotificationAdapter>(NotificationAdapter);
    const original = notifier.send.bind(notifier);
    notifier.send = () => Promise.reject(new Error('smtp down'));
    const body = wizardPayload({ admin: { mobile: '9000000002' } });
    let tenantId: string;
    try {
      const r = await onboard(body).expect(200);
      expect(r.body.data.invitation.status).toBe('FAILED');
      tenantId = r.body.data.tenant.id;
    } finally {
      notifier.send = original;
    }
    await webOtpLogin(h, body.company.code, '9000000002');
    const re = await h
      .http()
      .post(`${api}/platform/tenants/${tenantId}/admin/resend-invite`)
      .set(sa.headers)
      .send({ reason: 'Invitation e-mail bounced' }) // reason required since the Phase 3 review (S-L4)
      .expect(200);
    expect(re.body.data.status).toBe('SENT');
    const failed = await h.owner.platformAuditLog.count({
      where: { tenantId, action: 'platform.tenant.invitation_failed' },
    });
    expect(failed).toBe(1);
  });

  it('lifecycle is a data-driven state machine: invalid transitions → INVALID_TRANSITION with allowed targets; history kept', async () => {
    const body = wizardPayload({ subscription: { trial: true } });
    const t = (await onboard(body).expect(200)).body.data.tenant;
    const status = (to: string, reason = `to ${to}`) =>
      h.http().post(`${api}/platform/tenants/${t.id}/status`).set(sa.headers).send({ status: to, reason });

    const bad = await status('ARCHIVED').expect(409);
    expect(bad.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { from: 'TRIAL', to: 'ARCHIVED' } });
    expect(bad.body.error.details.allowed.sort()).toEqual(['ACTIVE', 'EXPIRED', 'SUSPENDED']);

    // Code editable while TRIAL and never activated.
    const newCode = `${body.company.code}X`;
    await h
      .http()
      .patch(`${api}/platform/tenants/${t.id}`)
      .set(sa.headers)
      .send({ code: newCode, reason: 'typo' })
      .expect(200);
    expect((await status('ACTIVE').expect(200)).body.data).toMatchObject({
      fromStatus: 'TRIAL',
      status: 'ACTIVE',
      action: 'activate',
    });
    const locked = await h
      .http()
      .patch(`${api}/platform/tenants/${t.id}`)
      .set(sa.headers)
      .send({ code: `${newCode}Y`, reason: 'again' })
      .expect(409);
    expect(locked.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'IMMUTABLE_AFTER_ACTIVATION' } });

    const s = await webOtpLogin(h, newCode, '9000000001');
    const susp = await status('SUSPENDED').expect(200);
    expect(susp.body.data.revokedSessions).toBeGreaterThanOrEqual(1);
    const blocked = await h.http().get(`${api}/auth/me`).set(s.headers).expect(403);
    expect(blocked.body.error.code).toBe('TENANT_SUSPENDED');
    await status('ACTIVE').expect(200); // reactivate
    await status('EXPIRED').expect(200);
    await status('ARCHIVED').expect(200);
    const dead = await status('ACTIVE').expect(409);
    expect(dead.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { allowed: [] } });

    const hist = await h
      .http()
      .get(`${api}/platform/tenants/${t.id}/status-history?pageSize=50`)
      .set(sa.headers)
      .expect(200);
    expect(hist.body.data.map((x: { toStatus: string }) => x.toStatus)).toEqual([
      'ARCHIVED',
      'EXPIRED',
      'ACTIVE',
      'SUSPENDED',
      'ACTIVE',
      'TRIAL',
    ]);
    expect(hist.body.data[0]).toMatchObject({
      actorType: 'PLATFORM_USER',
      actorPlatformUserId: sa.id,
      reason: 'to ARCHIVED',
    });
    expect(hist.body.pagination).toMatchObject({ total: 6, page: 1 });

    const tr = await h.http().get(`${api}/platform/tenant-status-transitions`).set(sa.headers).expect(200);
    expect(tr.body.data).toContainEqual(
      expect.objectContaining({ fromStatus: 'SUSPENDED', toStatus: 'ACTIVE', action: 'reactivate' }),
    );
  });

  it('profile edit bumps config_version and stores a snapshot of the new version', async () => {
    const t = (await onboard(wizardPayload()).expect(200)).body.data.tenant;
    const r = await h
      .http()
      .patch(`${api}/platform/tenants/${t.id}`)
      .set(sa.headers)
      .send({ name: 'Renamed Org', contactName: 'Ravi', reason: 'Rebrand' })
      .expect(200);
    expect(r.body.data).toMatchObject({ name: 'Renamed Org', contactName: 'Ravi', configVersion: 2 });
    const snaps = await withTenantTx(h.owner, t.id, (tx) =>
      tx.tenantConfigSnapshot.findMany({ where: { tenantId: t.id }, orderBy: { configVersion: 'asc' } }),
    );
    expect(snaps.map((s) => s.configVersion)).toEqual([1, 2]);
    // contact-only change: audited, no config bump
    const c = await h
      .http()
      .patch(`${api}/platform/tenants/${t.id}`)
      .set(sa.headers)
      .send({ contactName: 'Meera', reason: 'x' })
      .expect(200);
    expect(c.body.data.configVersion).toBe(2);
  });

  it('organization list: search, status / plan filters, sort and page metadata', async () => {
    const a = wizardPayload({ subscription: { planKey: 'STARTER' } });
    const ta = (await onboard(a).expect(200)).body.data.tenant;
    const bySearch = await h.http().get(`${api}/platform/tenants?search=${a.company.code}`).set(sa.headers).expect(200);
    expect(bySearch.body.data).toHaveLength(1);
    expect(bySearch.body.data[0]).toMatchObject({ id: ta.id, subscription: { planKey: 'STARTER', status: 'ACTIVE' } });
    const byPlan = await h
      .http()
      .get(`${api}/platform/tenants?planKey=STARTER&pageSize=100`)
      .set(sa.headers)
      .expect(200);
    expect(
      byPlan.body.data.every((x: { subscription: { planKey: string } }) => x.subscription.planKey === 'STARTER'),
    ).toBe(true);
    expect(byPlan.body.data.map((x: { id: string }) => x.id)).toContain(ta.id);
    const page = await h
      .http()
      .get(`${api}/platform/tenants?pageSize=2&sort=name&order=asc`)
      .set(sa.headers)
      .expect(200);
    expect(page.body.data).toHaveLength(2);
    expect(page.body.pagination).toMatchObject({ page: 1, pageSize: 2, hasMore: true, nextCursor: '2' });
    const archived = await h
      .http()
      .get(`${api}/platform/tenants?status=ARCHIVED&pageSize=100`)
      .set(sa.headers)
      .expect(200);
    expect(archived.body.data.every((x: { status: string }) => x.status === 'ARCHIVED')).toBe(true);
  });

  it('viewer roles are read-only; tenant tokens never reach /platform/*', async () => {
    const viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
    const t = (await onboard(wizardPayload()).expect(200)).body.data.tenant;
    for (const path of [
      '/platform/tenants',
      `/platform/tenants/${t.id}`,
      '/platform/templates',
      '/platform/tenant-status-transitions',
      '/platform/app-versions',
      '/platform/maintenance',
    ]) {
      await h.http().get(`${api}${path}`).set(viewer.headers).expect(200);
    }
    for (const call of [
      h.http().post(`${api}/platform/tenants`).set(viewer.headers).send(wizardPayload()),
      h.http().patch(`${api}/platform/tenants/${t.id}`).set(viewer.headers).send({ name: 'x', reason: 'x' }),
      h
        .http()
        .post(`${api}/platform/tenants/${t.id}/status`)
        .set(viewer.headers)
        .send({ status: 'SUSPENDED', reason: 'x' }),
    ]) {
      const r = await call;
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('FORBIDDEN');
    }
    const T = await seedTestTenant(h, 'TOK');
    const s = await login(h, T.code);
    await h
      .http()
      .get(`${api}/platform/tenants`)
      .set({ Authorization: `Bearer ${s.accessToken}` })
      .expect(401);
  });

  it('new governance tables are tenant-isolated by FORCE RLS; only withPlatform reads across tenants; history is append-only', async () => {
    const A = (await onboard(wizardPayload()).expect(200)).body.data.tenant.id as string;
    const B = (await onboard(wizardPayload()).expect(200)).body.data.tenant.id as string;
    const forced = await app.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname IN ('tenant_status_history','tenant_subscriptions','subscription_history',
        'tenant_entitlement_overrides','entitlement_history','tenant_hierarchy_quotas','tenant_config_snapshots',
        'tenant_subscription_addons') AND relrowsecurity AND relforcerowsecurity`;
    expect(forced).toHaveLength(8);
    expect(await app.tenantSubscription.count()).toBe(0); // no context → nothing
    const seenByA = await withTenantTx(app, A, async (tx) => ({
      subs: await tx.tenantSubscription.findMany(),
      hist: await tx.tenantStatusHistory.findMany(),
      snaps: await tx.tenantConfigSnapshot.findMany(),
      rawB: await tx.$queryRawUnsafe<unknown[]>('SELECT * FROM tenant_subscriptions WHERE tenant_id = $1::uuid', B),
    }));
    expect(seenByA.subs.every((s) => s.tenantId === A)).toBe(true);
    expect(seenByA.subs).toHaveLength(1);
    expect(seenByA.hist.every((s) => s.tenantId === A)).toBe(true);
    expect(seenByA.snaps.every((s) => s.tenantId === A)).toBe(true);
    expect(seenByA.rawB).toHaveLength(0);
    // Tenant A cannot write rows labelled as B.
    await expect(
      withTenantTx(app, A, (tx) =>
        tx.tenantStatusHistory.create({ data: { tenantId: B, toStatus: 'ACTIVE', action: 'x', actorType: 'SYSTEM' } }),
      ),
    ).rejects.toThrow();
    // History is append-only for the API role.
    await expect(
      withTenantTx(app, A, (tx) => tx.$executeRawUnsafe(`UPDATE tenant_status_history SET reason = 'x'`)),
    ).rejects.toThrow();
    // Platform context sees both.
    const both = await app.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.platform_access', 'on', true)`;
      return tx.tenantSubscription.findMany({ where: { tenantId: { in: [A, B] } } });
    });
    expect(both).toHaveLength(2);
  });

  it('templates: list / get / create (duplicate key) / update (new version) / inactive template refused by the wizard', async () => {
    const list = await h.http().get(`${api}/platform/templates`).set(sa.headers).expect(200);
    expect(list.body.data).toContainEqual(expect.objectContaining({ key: 'STANDARD', isActive: true }));
    const std = (await h.http().get(`${api}/platform/templates/STANDARD`).set(sa.headers).expect(200)).body.data;
    const key = `TPL_${randomUUID().slice(0, 6).toUpperCase()}`;
    await h
      .http()
      .post(`${api}/platform/templates`)
      .set(sa.headers)
      .send({ key, name: 'Pharma lite', bundle: std.bundle, reason: 'new' })
      .expect(200);
    const dup = await h
      .http()
      .post(`${api}/platform/templates`)
      .set(sa.headers)
      .send({ key, name: 'x', bundle: std.bundle, reason: 'x' })
      .expect(409);
    expect(dup.body.error.code).toBe('DUPLICATE');
    const upd = await h
      .http()
      .patch(`${api}/platform/templates/${key}`)
      .set(sa.headers)
      .send({ bundle: { ...std.bundle, adminRoleKey: 'MANAGER' }, isActive: false, reason: 'retire' })
      .expect(200);
    expect(upd.body.data).toMatchObject({ version: 2, isActive: false });
    const bad = await h
      .http()
      .post(`${api}/platform/templates`)
      .set(sa.headers)
      .send({ key: `${key}_B`, name: 'x', bundle: { ...std.bundle, adminRoleKey: 'NOBODY' }, reason: 'x' })
      .expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    const r = await onboard(wizardPayload({ templateKey: key })).expect(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });
});
