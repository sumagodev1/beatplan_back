/**
 * Phase 3 close-out contract (docs/generated/PHASE3_CLOSEOUT_CONTRACT.md E1–E9, audit items P3-B1…B10).
 */
import { randomUUID } from 'node:crypto';
import type { ConsoleEmailAdapter } from '../../src/common/email/console-email.adapter.js';
import { EmailAdapter } from '../../src/common/email/email.adapter.js';
import type { ConsoleNotificationAdapter } from '../../src/common/notify/console-notification.adapter.js';
import { NotificationAdapter } from '../../src/common/notify/notification.adapter.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  runJobAndWait,
  seedTestTenant,
  WEB,
  webLogin,
  webOtpLogin,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 close-out — E1…E9', () => {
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
  const patch = (path: string, body: object = {}, who: SA = sa) =>
    h.http().patch(`${api}/platform${path}`).set(who.headers).send(body);
  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const body = wizardPayload(over);
    const r = await post('/tenants', body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { id: r.body.data.tenant.id as string, code: body.company.code, name: body.company.name };
  };
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const meter = async (tenantId: string, asOf = today()) => {
    const r = await runJobAndWait(h, sa.headers, 'usage.metering', {
      tenantId,
      asOf,
      reason: 'Close-out test metering',
    });
    expect(r.body.data.status, JSON.stringify(r.body)).toBe('SUCCEEDED');
  };

  // ── E1 ──
  describe('E1 platform users and roles', () => {
    it('role catalogue is data; read by SA / viewer, not support', async () => {
      const r = await get('/roles', viewer).expect(200);
      expect(r.body.data.map((x: { key: string }) => x.key)).toEqual([
        'SUPER_ADMIN',
        'PLATFORM_SUPPORT',
        'PLATFORM_VIEWER',
      ]);
      expect(r.body.data[0]).toMatchObject({ name: 'Super Admin', description: expect.any(String) });
      await get('/roles', support).expect(403);
    });

    it('create: invitation e-mail with a working set-password link, Idempotency-Key replay, DUPLICATE, validation, audit', async () => {
      const mail = h.app.get<ConsoleEmailAdapter>(EmailAdapter);
      const email = `new-${randomUUID().slice(0, 8)}@beatplan.test`;
      const key = `pu-${randomUUID()}`;
      const body = { email, name: 'New Viewer', roles: ['PLATFORM_VIEWER'], reason: 'Hired for reporting' };
      const sent = mail.sent.length;
      const c = await post('/users', body).set('Idempotency-Key', key).expect(200);
      expect(c.body.data).toMatchObject({
        user: { email, name: 'New Viewer', roles: ['PLATFORM_VIEWER'], status: 'ACTIVE', lastLoginAt: null },
        invitation: { status: 'SENT', channel: 'EMAIL' },
      });
      const replay = await post('/users', body).set('Idempotency-Key', key).expect(200);
      expect(replay.body.data.user.id).toBe(c.body.data.user.id);
      expect(await h.owner.platformUser.count({ where: { email } })).toBe(1);
      const invite = mail.sent.slice(sent).find((m) => m.to === email);
      expect(invite).toBeDefined();
      expect(mail.sent.slice(sent).filter((m) => m.to === email)).toHaveLength(1);

      const dup = await post('/users', { ...body, name: 'Other' }).expect(409);
      expect(dup.body.error.code).toBe('DUPLICATE');
      const unknownRole = await post('/users', { ...body, email: `x-${email}`, roles: ['GOD_MODE'] }).expect(400);
      expect(unknownRole.body.error.details[0].path).toBe('roles');
      await post('/users', { ...body, email: `y-${email}`, roles: [] }).expect(400);
      const noReason = await post('/users', { ...body, email: `z-${email}`, reason: 'abc' }).expect(400);
      expect(noReason.body.error.code).toBe('VALIDATION_FAILED');
      await post('/users', { ...body, email: `v-${email}` }, viewer).expect(403);
      await post('/users', { ...body, email: `s-${email}` }, support).expect(403);

      const audit = await h.owner.platformAuditLog.findFirst({
        where: { action: 'platform.user.created', entityId: c.body.data.user.id },
      });
      expect(audit).toMatchObject({ actorPlatformUserId: sa.id, reason: 'Hired for reporting' });

      // The invitation link sets the password; the new viewer signs in and is read-only.
      const token = decodeURIComponent(/token=([^&\s]+)/.exec(invite!.text)![1]!);
      await h
        .http()
        .post(`${api}/platform/auth/password/reset`)
        .set(WEB)
        .send({ token, newPassword: 'Viewer@Pass12' })
        .expect(200);
      const li = await h
        .http()
        .post(`${api}/platform/auth/login`)
        .set(WEB)
        .send({ email, password: 'Viewer@Pass12' })
        .expect(200);
      expect(li.body.data.user.roles).toEqual(['PLATFORM_VIEWER']);
    });

    it('list: search, role and status filters, paged; support → 403', async () => {
      const email = `list-${randomUUID().slice(0, 8)}@beatplan.test`;
      const c = await post('/users', {
        email,
        name: 'Listed Support',
        roles: ['PLATFORM_SUPPORT'],
        reason: 'Support hire',
      });
      const r = await get(`/users?q=${email}`, viewer).expect(200);
      expect(r.body.data).toEqual([expect.objectContaining({ id: c.body.data.user.id, roles: ['PLATFORM_SUPPORT'] })]);
      expect(r.body.pagination).toMatchObject({ page: 1, total: 1, hasMore: false });
      const byRole = await get(`/users?role=PLATFORM_SUPPORT&pageSize=100`).expect(200);
      expect(byRole.body.data.every((u: { roles: string[] }) => u.roles.includes('PLATFORM_SUPPORT'))).toBe(true);
      await patch(`/users/${c.body.data.user.id}`, { status: 'DISABLED', reason: 'Left the company' }).expect(200);
      const disabled = await get(`/users?status=DISABLED&q=${email}`).expect(200);
      expect(disabled.body.data[0]).toMatchObject({ status: 'DISABLED' });
      expect((await get(`/users?status=ACTIVE&q=${email}`).expect(200)).body.data).toEqual([]);
      await get('/users', support).expect(403);
      await get('/users?status=GONE').expect(400);
    });

    it('update: roles change audited; disabling revokes sessions; SELF and LAST_SUPER_ADMIN rules', async () => {
      const other = await platformLogin(h, ['PLATFORM_VIEWER']);
      const up = await patch(`/users/${other.id}`, {
        roles: ['PLATFORM_VIEWER', 'PLATFORM_SUPPORT'],
        reason: 'Covers support',
      });
      expect(up.status).toBe(200);
      expect(up.body.data.roles).toEqual(['PLATFORM_SUPPORT', 'PLATFORM_VIEWER']);
      await patch(`/users/${other.id}`, { reason: 'Nothing to change' }).expect(400);
      await patch(`/users/${other.id}`, { status: 'DISABLED' }).expect(400); // reason required
      await patch(`/users/${randomUUID()}`, { status: 'DISABLED', reason: 'Unknown user' }).expect(404);

      await get('/roles', other).expect(200);
      const off = await patch(`/users/${other.id}`, { status: 'DISABLED', reason: 'Contract ended' }).expect(200);
      expect(off.body.data.status).toBe('DISABLED');
      const dead = await get('/roles', other).expect(401);
      expect(dead.body.error.details.reason).toBe('SESSION_REVOKED');
      const audit = await h.owner.platformAuditLog.findFirst({
        where: { action: 'platform.user.updated', entityId: other.id },
        orderBy: { createdAt: 'desc' },
      });
      expect(audit).toMatchObject({ reason: 'Contract ended', metadata: { revokedSessions: 1 } });

      // Self rules (another active Super Admin exists).
      await platformLogin(h, ['SUPER_ADMIN']);
      const selfOff = await patch(`/users/${sa.id}`, { status: 'DISABLED', reason: 'I quit today' }).expect(409);
      expect(selfOff.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { reason: 'SELF' } });
      const selfDemote = await patch(`/users/${sa.id}`, { roles: ['PLATFORM_VIEWER'], reason: 'Step down' }).expect(
        409,
      );
      expect(selfDemote.body.error.details.reason).toBe('SELF');

      // Last active Super Admin: every other SA is made inactive for the duration of the check.
      const others = await h.owner.platformUser.findMany({
        where: { id: { not: sa.id }, status: 'ACTIVE', roleKeys: { has: 'SUPER_ADMIN' } },
        select: { id: true },
      });
      await h.owner.platformUser.updateMany({
        where: { id: { in: others.map((o) => o.id) } },
        data: { status: 'INACTIVE' },
      });
      try {
        const last = await patch(`/users/${sa.id}`, { roles: ['PLATFORM_VIEWER'], reason: 'Step down' }).expect(409);
        expect(last.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { reason: 'LAST_SUPER_ADMIN' } });
        const lastOff = await patch(`/users/${sa.id}`, { status: 'DISABLED', reason: 'Leaving' }).expect(409);
        expect(lastOff.body.error.details.reason).toBe('LAST_SUPER_ADMIN');
      } finally {
        await h.owner.platformUser.updateMany({
          where: { id: { in: others.map((o) => o.id) } },
          data: { status: 'ACTIVE' },
        });
      }
      // Demoting another Super Admin is fine while one remains.
      const second = await platformLogin(h, ['SUPER_ADMIN']);
      await patch(`/users/${second.id}`, { roles: ['PLATFORM_VIEWER'], reason: 'No longer an admin' }).expect(200);
      await patch(`/users/${sa.id}`, { roles: ['SUPER_ADMIN'], reason: 'No change' }, viewer).expect(403);
      await patch(`/users/${sa.id}`, { roles: ['SUPER_ADMIN'], reason: 'No change' }, support).expect(403);
    });
  });

  // ── E3 ──
  describe('E3 platform system settings', () => {
    type Settings = { version: number; settings: Record<string, unknown> };
    const settings = async (): Promise<Settings> => (await get('/settings').expect(200)).body.data as Settings;

    it('defaults, optimistic version, validation per key, history, effect on billing and platform security', async () => {
      const s0 = await settings();
      expect(s0.settings).toEqual({
        'billing.policy': { reminderDays: [30, 15, 7, 1], graceDays: 0, trialDays: 14 },
        'platform.security': expect.objectContaining({
          passwordMinLength: 10,
          lockoutThreshold: 5,
          lockoutMinutes: 15,
        }),
        'quota.alerts': { thresholdsPct: [80, 90, 100] },
        'client.requests': { retentionDays: 730 },
      });
      await get('/settings', viewer).expect(200);
      await get('/settings', support).expect(403);
      await patch('/settings', {
        key: 'quota.alerts',
        value: { thresholdsPct: [75] },
        reason: 'x',
        version: s0.version,
      }).expect(400);
      const bad = await patch('/settings', {
        key: 'quota.alerts',
        value: { thresholdsPct: [0, 150] },
        reason: 'Invalid thresholds',
        version: s0.version,
      }).expect(400);
      expect(bad.body.error.code).toBe('VALIDATION_FAILED');
      expect(bad.body.error.details[0].path).toMatch(/^value\.thresholdsPct/);
      await patch('/settings', { key: 'nope', value: {}, reason: 'Unknown key', version: s0.version }).expect(400);
      await patch('/settings', {
        key: 'billing.policy',
        value: { reminderDays: [10], graceDays: 0 },
        reason: 'Missing trial days',
        version: s0.version,
      }).expect(400);
      await patch(
        '/settings',
        { key: 'quota.alerts', value: { thresholdsPct: [70] }, reason: 'Viewer change', version: s0.version },
        viewer,
      ).expect(403);

      const original = s0.settings;
      try {
        const s1 = await patch('/settings', {
          key: 'billing.policy',
          value: { reminderDays: [20, 5], graceDays: 2, trialDays: 21 },
          reason: 'New renewal policy',
          version: s0.version,
        }).expect(200);
        expect(s1.body.data).toMatchObject({
          version: s0.version + 1,
          settings: { 'billing.policy': { reminderDays: [20, 5], graceDays: 2, trialDays: 21 } },
          updatedBy: { id: sa.id },
        });
        const stale = await patch('/settings', {
          key: 'quota.alerts',
          value: { thresholdsPct: [50] },
          reason: 'Stale version',
          version: s0.version,
        }).expect(409);
        expect(stale.body.error).toMatchObject({
          code: 'CONFLICT',
          retryable: true,
          details: { reason: 'VERSION_CONFLICT', currentVersion: s0.version + 1 },
        });

        // Billing reads the new policy at once (reminder days of a subscription view, trial default of a new plan).
        const t = await onboard();
        const view = await get(`/tenants/${t.id}/subscription`).expect(200);
        expect(view.body.data.reminderDays).toEqual([20, 5]);
        const planKey = `CLOSE_${randomUUID().slice(0, 6).toUpperCase()}`;
        const plan = await post('/plans', {
          key: planKey,
          name: 'Close-out plan',
          tierOrder: 900,
          entitlements: [],
          prices: [{ billingCycle: 'MONTHLY', amount: '10.00' }],
          reason: 'Plan for the settings test',
        }).expect(200);
        expect(plan.body.data.trialDays).toBe(21);

        // platform.security: lockout threshold applies to platform login.
        const s2 = await patch('/settings', {
          key: 'platform.security',
          value: { passwordMinLength: 12, lockoutThreshold: 2, lockoutMinutes: 5, sessionIdleMinutes: 60 },
          reason: 'Tighter lockout',
          version: s1.body.data.version,
        }).expect(200);
        const victim = await platformLogin(h, ['PLATFORM_VIEWER']);
        for (let i = 0; i < 2; i++) {
          await h
            .http()
            .post(`${api}/platform/auth/login`)
            .set(WEB)
            .send({ email: victim.email, password: 'Wrong@Pass99' });
        }
        const locked = await h
          .http()
          .post(`${api}/platform/auth/login`)
          .set(WEB)
          .send({ email: victim.email, password: victim.password })
          .expect(423);
        expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');

        const hist = await get('/settings/history?key=billing.policy', viewer).expect(200);
        expect(hist.body.data[0]).toMatchObject({
          key: 'billing.policy',
          reason: 'New renewal policy',
          actorPlatformUserId: sa.id,
          before: { reminderDays: [30, 15, 7, 1], graceDays: 0, trialDays: 14 },
          after: { reminderDays: [20, 5], graceDays: 2, trialDays: 21 },
          version: s0.version + 1,
        });
        const all = await get('/settings/history').expect(200);
        expect(all.body.data.map((r: { key: string }) => r.key)).toEqual(
          expect.arrayContaining(['billing.policy', 'platform.security']),
        );
        expect(s2.body.data.version).toBe(s0.version + 2);
      } finally {
        let v = (await settings()).version;
        for (const key of ['billing.policy', 'platform.security', 'quota.alerts']) {
          const r = await patch('/settings', {
            key,
            value: original[key],
            reason: 'Restore test defaults',
            version: v,
          });
          expect(r.status, JSON.stringify(r.body)).toBe(200);
          v = r.body.data.version;
        }
      }
    });

    it('platform sessions idle longer than sessionIdleMinutes cannot be refreshed', async () => {
      const u = await platformLogin(h, ['PLATFORM_VIEWER']);
      await h.owner.platformSession.updateMany({
        where: { platformUserId: u.id },
        data: { lastSeenAt: new Date(Date.now() - 9 * 3600_000) }, // default idle limit is 8 h
      });
      const r = await h
        .http()
        .post(`${api}/platform/auth/refresh`)
        .set(WEB)
        .send({ refreshToken: u.refreshToken })
        .expect(401);
      expect(r.body.error.details.reason).toBe('SESSION_EXPIRED');
    });
  });

  // ── E2 + E4 ──
  describe('E2 usage report and E4 dashboard', () => {
    it('usage report: latest usage row on or before asOf, limits, utilization, totals; export CSV; roles', async () => {
      const t = await onboard({ subscription: { planKey: 'GROWTH' } });
      await meter(t.id);
      const r = await get(`/usage?q=${t.code}`, viewer).expect(200);
      expect(r.body.data).toMatchObject({
        totals: { organizations: 1, activeUsers: 1, totalUsers: 1, licensedUsers: 100, devices: 0 },
        page: 1,
        total: 1,
        hasMore: false,
        asOf: today(),
      });
      expect(r.body.data.rows[0]).toMatchObject({
        tenantId: t.id,
        orgCode: t.code,
        planKey: 'GROWTH',
        activeUsers: 1,
        maxUsers: 100,
        utilizationPct: 1,
        hierarchyDepthUsed: expect.any(Number),
        maxHierarchyLevels: expect.any(Number),
        modulesEnabled: expect.any(Number),
        measuredOn: today(),
      });
      expect(r.body.data.rows[0].modulesEnabled).toBeGreaterThan(0);
      const before = await get(`/usage?q=${t.code}&asOf=2020-01-01`).expect(200);
      expect(before.body.data.rows[0]).toMatchObject({ measuredOn: null, activeUsers: 0 });
      await get(`/usage?q=${t.code}`, support).expect(403);
      await get('/usage?asOf=2027-02-30').expect(400);
      const filtered = await get(`/usage?q=${t.code}&planKey=STARTER`).expect(200);
      expect(filtered.body.data.total).toBe(0);

      const csv = await get(`/usage/export.csv?q=${t.code}`, viewer).expect(200);
      expect(csv.headers['content-type']).toMatch(/^text\/csv/);
      expect(csv.text.charCodeAt(0)).toBe(0xfeff);
      const lines = csv.text.slice(1).trim().split('\r\n');
      expect(lines[0]).toMatch(/^tenantId,orgCode,name,status,planKey/);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain(t.code);
      const audit = await h.owner.platformAuditLog.findFirst({
        where: { action: 'platform.export', entityId: 'usage', actorPlatformUserId: viewer.id },
        orderBy: { createdAt: 'desc' },
      });
      expect(audit?.metadata).toMatchObject({ export: 'usage', rows: 1, filters: { q: t.code } });
      await get(`/usage/export.csv?q=${t.code}`, support).expect(403);
    });

    it('dashboard: filters narrow every block; new blocks; support sees aggregates only; bad range → 400', async () => {
      const industry = `IND${randomUUID().slice(0, 6)}`;
      const t = await onboard({ company: { industry }, subscription: { planKey: 'GROWTH' } });
      await meter(t.id);
      const d = await get(`/dashboard?industry=${industry}`).expect(200);
      expect(Object.values(d.body.data.tenantsByStatus as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(1);
      expect(d.body.data).toMatchObject({
        subscriptionsByPlan: [{ planKey: 'GROWTH', count: 1 }],
        users: { total: 1, active: 1 },
        activeSessions: expect.any(Number),
        utilization: { usersPct: 1, hierarchyPct: expect.any(Number), storagePct: 0 },
        forceUpdateCompliance: { devices: 0, onSupportedBuild: 0, pct: null },
      });
      expect(d.body.data.moduleAdoption).toEqual(expect.arrayContaining([{ moduleKey: 'visits', organizations: 1 }]));
      expect(d.body.data.recentActivity.length).toBeGreaterThan(0);
      expect(d.body.data.recentActivity[0]).toMatchObject({
        action: expect.any(String),
        createdAt: expect.any(String),
      });
      expect(Array.isArray(d.body.data.securityAlerts)).toBe(true);
      // Existing fields keep their shape.
      expect(d.body.data).toHaveProperty('usage.billableActiveUsers');
      expect(d.body.data).toHaveProperty('expiringIn30Days');

      const none = await get(`/dashboard?industry=${industry}&status=SUSPENDED`).expect(200);
      expect(none.body.data).toMatchObject({ tenantsByStatus: {}, users: { total: 0 }, moduleAdoption: [] });

      const sup = await get(`/dashboard?industry=${industry}`, support).expect(200);
      expect(sup.body.data).toMatchObject({ recentActivity: [], securityAlerts: [], users: { total: 1 } });
      const v = await get('/dashboard', viewer).expect(200);
      expect(v.body.data.recentActivity.length).toBeGreaterThan(0);
      await get('/dashboard?from=2026-02-10&to=2026-02-01').expect(400);
      const old = await get('/dashboard?from=2001-01-01&to=2001-01-02').expect(200);
      expect(old.body.data.recentActivity).toEqual([]);
    });
  });

  // ── E5 ──
  describe('E5 organization detail views', () => {
    it('users (masked), devices, audit, hierarchy summary — SA / viewer only, each read audited', async () => {
      const T = await seedTestTenant(h, 'VIEW');
      await login(h, T.code);
      const admin = await webLogin(h, T.code, T.adminEmail);
      await h
        .http()
        .post(`${api}/admin/users`)
        .set(admin.headers)
        .send({
          employeeCode: 'LVL-1',
          name: 'Level Two',
          mobile: '9811112222',
          email: 'level.two@example.com',
          roleKeys: ['FIELD_EMPLOYEE'],
          placement: { nodeId: T.nodeIds.ORG_REPORTING!.mgr },
        })
        .expect(200);
      const audits = await h.owner.platformAuditLog.count({
        where: { action: 'platform.tenant.viewed', tenantId: T.tenantId },
      });

      const users = await get(`/tenants/${T.tenantId}/users?pageSize=10`, viewer).expect(200);
      expect(users.body.pagination).toMatchObject({ total: 4 });
      const lvl = users.body.data.find((u: { employeeCode: string }) => u.employeeCode === 'LVL-1');
      expect(lvl).toMatchObject({
        name: 'Level Two',
        roles: ['FIELD_EMPLOYEE'],
        status: 'ACTIVE',
        mobileMasked: '******2222',
        emailMasked: 'l***@example.com',
      });
      expect(JSON.stringify(users.body.data)).not.toContain('9811112222');
      expect(JSON.stringify(users.body.data)).not.toContain('level.two@');
      const found = await get(`/tenants/${T.tenantId}/users?q=LVL`).expect(200);
      expect(found.body.data).toHaveLength(1);

      const devices = await get(`/tenants/${T.tenantId}/devices`).expect(200);
      expect(devices.body.data[0]).toMatchObject({
        userName: 'Field User',
        platform: 'android',
        status: 'ACTIVE',
        lastSeenAt: expect.any(String),
      });
      expect(devices.body.data[0]).not.toHaveProperty('deviceKey');

      const audit = await get(`/tenants/${T.tenantId}/audit?action=user.`).expect(200);
      expect(audit.body.data[0]).toMatchObject({ action: 'user.created', actorName: 'Org Admin', channel: 'WEB' });
      expect(audit.body.data[0]).not.toHaveProperty('after');

      const hs = await get(`/tenants/${T.tenantId}/hierarchy-summary`).expect(200);
      expect(hs.body.data).toEqual(
        // Phase 5: level 2 of the seeded reporting tree ("Manager") holds the manager and the new person.
        expect.arrayContaining([{ treeKey: 'ORG_REPORTING', levelOrder: 2, levelName: 'Manager', users: 2 }]),
      );

      for (const v of ['users', 'devices', 'audit', 'hierarchy-summary']) {
        const r = await get(`/tenants/${T.tenantId}/${v}`, support).expect(403);
        expect(r.body.error.code).toBe('FORBIDDEN');
      }
      await get(`/tenants/${randomUUID()}/users`).expect(404);
      expect(
        await h.owner.platformAuditLog.count({ where: { action: 'platform.tenant.viewed', tenantId: T.tenantId } }),
      ).toBe(audits + 5);
    });
  });

  // ── E6 ──
  describe('E6 device limit = min(policy, entitlement)', () => {
    const register = async (code: string) => {
      const s = await login(h, code, '9876543210', false);
      return h
        .http()
        .post(`${api}/mobile/devices/register`)
        .set(s.headers)
        .send({ deviceId: s.deviceId, platform: 'android', model: 'Test' });
    };

    it('entitlement below the policy wins (GROWTH: 2 devices, policy 5)', async () => {
      const T = await seedTestTenant(h, 'DEVE', { planKey: 'GROWTH', security: { maxDevicesPerUser: 5 } });
      // Drop the seed's mirror override → the plan's max_devices_per_user (2) applies.
      await h.owner.tenantEntitlementOverride.deleteMany({ where: { tenantId: T.tenantId } });
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      expect((await register(T.code)).status).toBe(200);
      expect((await register(T.code)).status).toBe(200);
      const third = await register(T.code);
      expect(third.status).toBe(403);
      expect(third.body.error).toMatchObject({
        code: 'DEVICE_LIMIT_REACHED',
        details: { maxDevices: 2, policyLimit: 5, entitlementLimit: 2 },
      });
    });

    it('policy below the entitlement wins (policy 1, GROWTH 2); admin reactivation uses the same limit', async () => {
      const T = await seedTestTenant(h, 'DEVP', { planKey: 'GROWTH', security: { maxDevicesPerUser: 1 } });
      await h.owner.tenantEntitlementOverride.deleteMany({ where: { tenantId: T.tenantId } });
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      expect((await register(T.code)).status).toBe(200);
      const second = await register(T.code);
      expect(second.body.error).toMatchObject({
        code: 'DEVICE_LIMIT_REACHED',
        details: { maxDevices: 1, policyLimit: 1, entitlementLimit: 2 },
      });

      // Admin reactivation: entitlement lowered to 1 by an override while the policy allows 3.
      await h.owner.tenant.update({
        where: { id: T.tenantId },
        data: { policyDefaults: { auth: { loginMethods: ['OTP', 'PASSWORD'] }, device: { maxPerUser: 3 } } },
      });
      const admin = await webLogin(h, T.code, T.adminEmail);
      const [dev] = (await h.http().get(`${api}/admin/devices?status=ACTIVE`).set(admin.headers).expect(200)).body.data;
      await h
        .http()
        .post(`${api}/admin/devices/${dev.id}/revoke`)
        .set(admin.headers)
        .send({ reason: 'Phone lost', wipe: false })
        .expect(200);
      expect((await register(T.code)).status).toBe(200); // policy 3 / plan 2 → 2: one active now
      const ov = await h
        .http()
        .put(`${api}/platform/tenants/${T.tenantId}/entitlements/overrides`)
        .set(sa.headers)
        .send({ overrides: [{ featureKey: 'max_devices_per_user', limitValue: 1 }], reason: 'One phone per person' });
      expect(ov.status, JSON.stringify(ov.body)).toBe(200);
      const re = await h
        .http()
        .post(`${api}/admin/devices/${dev.id}/reactivate`)
        .set(admin.headers)
        .send({ reason: 'Phone found again' })
        .expect(403);
      expect(re.body.error).toMatchObject({
        code: 'DEVICE_LIMIT_REACHED',
        details: { maxDevices: 1, policyLimit: 3, entitlementLimit: 1 },
      });
    });
  });

  // ── E7 ──
  describe('E7 quota threshold alerts', () => {
    it('crossings fire once per threshold and period (alert row, outbox, audit, notification); open alerts on /admin/entitlements; resolved when usage falls', async () => {
      const t = await onboard({ subscription: { quotas: { maxUsers: 5 } } });
      const admin = await webOtpLogin(h, t.code, '9000000001');
      const notifier = h.app.get<ConsoleNotificationAdapter>(NotificationAdapter);
      const sent = notifier.sent.length;
      const create = (n: number) =>
        h
          .http()
          .post(`${api}/admin/users`)
          .set(admin.headers)
          .send({ employeeCode: `QA-${n}`, name: `Quota ${n}`, mobile: `96000000${n}0`, roleKeys: ['FIELD_EMPLOYEE'] });
      await create(1).expect(200); // 2 / 5 = 40 %
      await create(2).expect(200); // 3 / 5 = 60 %
      expect(await h.owner.quotaAlert.count({ where: { tenantId: t.id } })).toBe(0);
      await create(3).expect(200); // 4 / 5 = 80 % → 80
      await create(4).expect(200); // 5 / 5 = 100 % → 90, 100
      const full = await create(5).expect(409);
      expect(full.body.error.code).toBe('USER_LIMIT_EXCEEDED');
      await meter(t.id); // nightly check: nothing new (fires once)

      const rows = await h.owner.quotaAlert.findMany({ where: { tenantId: t.id }, orderBy: { thresholdPct: 'asc' } });
      expect(rows.map((r) => [r.metric, r.thresholdPct, r.usage, r.limit])).toEqual([
        ['max_users', 80, 4, 5],
        ['max_users', 90, 5, 5],
        ['max_users', 100, 5, 5],
      ]);
      const outbox = await withTenantTx(app, t.id, (tx) =>
        tx.outboxEvent.count({ where: { eventType: 'quota.threshold_reached' } }),
      );
      expect(outbox).toBe(3);
      const orgAudit = await withTenantTx(app, t.id, (tx) =>
        tx.auditLog.count({ where: { action: 'quota.threshold_reached' } }),
      );
      expect(orgAudit).toBe(3);
      const notes = notifier.sent
        .slice(sent)
        .filter((m) => m.tenantId === t.id && m.template === 'quota.threshold_reached');
      expect(notes).toHaveLength(3);
      expect(notes[0]!.subject).toContain('80%');

      const ent = await h.http().get(`${api}/admin/entitlements`).set(admin.headers).expect(200);
      expect(ent.body.data.alerts).toHaveLength(3);
      expect(ent.body.data.alerts[0]).toMatchObject({ metric: 'max_users', usage: expect.any(Number), limit: 5 });

      const list = await get(`/quota-alerts?tenantId=${t.id}`, viewer).expect(200);
      expect(list.body.pagination.total).toBe(3);
      expect(list.body.data[0]).toMatchObject({ tenantId: t.id, orgCode: t.code, periodKey: expect.any(String) });
      await get('/quota-alerts', support).expect(403);
      const allAlerts = await get('/quota-alerts?pageSize=100').expect(200);
      expect(allAlerts.body.pagination.total).toBeGreaterThanOrEqual(3);

      // Limit raised → usage back under every threshold → the open alerts are resolved; nothing fires again.
      await h
        .http()
        .put(`${api}/platform/tenants/${t.id}/entitlements/overrides`)
        .set(sa.headers)
        .send({ overrides: [{ featureKey: 'max_users', limitValue: 100 }], reason: 'Upgrade to 100 users' })
        .expect(200);
      await meter(t.id);
      const after = await h.http().get(`${api}/admin/entitlements`).set(admin.headers).expect(200);
      expect(after.body.data.alerts).toEqual([]);
      expect(await h.owner.quotaAlert.count({ where: { tenantId: t.id, resolvedAt: null } })).toBe(0);
      expect(await h.owner.quotaAlert.count({ where: { tenantId: t.id } })).toBe(3);
    });

    it('thresholds are data (quota.alerts setting)', async () => {
      const s = (await get('/settings').expect(200)).body.data;
      await patch('/settings', {
        key: 'quota.alerts',
        value: { thresholdsPct: [50] },
        reason: 'Earlier warning',
        version: s.version,
      }).expect(200);
      try {
        const t = await onboard({ subscription: { quotas: { maxUsers: 2 } } }); // admin = 1 / 2 = 50 %
        await meter(t.id);
        const rows = await h.owner.quotaAlert.findMany({ where: { tenantId: t.id, metric: 'max_users' } });
        expect(rows.map((r) => r.thresholdPct)).toEqual([50]);
      } finally {
        const cur = (await get('/settings').expect(200)).body.data;
        await patch('/settings', {
          key: 'quota.alerts',
          value: { thresholdsPct: [80, 90, 100] },
          reason: 'Restore defaults',
          version: cur.version,
        }).expect(200);
      }
    });
  });

  // ── E8 ──
  describe('E8 exports', () => {
    it('organizations and platform audit CSV: filters, BOM, formula-safe cells, audited; row cap → 400 TOO_MANY_ROWS', async () => {
      const t = await onboard({ company: { name: '=HYPERLINK("http://evil.test","x")' } });
      const csv = await get(`/tenants/export.csv?search=${t.code}`, viewer).expect(200);
      expect(csv.headers['content-disposition']).toMatch(/attachment; filename="organizations-\d{4}-\d{2}-\d{2}\.csv"/);
      expect(csv.text.charCodeAt(0)).toBe(0xfeff);
      const lines = csv.text.slice(1).trim().split('\r\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]!.split(',').slice(0, 3)).toEqual(['id', 'code', 'name']);
      expect(lines[1]).toContain(`"'=HYPERLINK(""http://evil.test"",""x"")"`);
      await get(`/tenants/export.csv?search=${t.code}`, support).expect(403);
      await get('/tenants/export.csv?status=NOPE').expect(400);

      const audit = await get(`/audit/export.csv?tenantId=${t.id}&action=platform.tenant`).expect(200);
      const alines = audit.text.slice(1).trim().split('\r\n');
      expect(alines[0]).toMatch(/^createdAt,action,entity,entityId,tenantId/);
      expect(alines.length).toBeGreaterThanOrEqual(2);
      expect(alines.slice(1).every((l) => l.includes('platform.tenant'))).toBe(true);
      await get('/audit/export.csv', support).expect(403);

      const exports = await h.owner.platformAuditLog.findMany({
        where: { action: 'platform.export', createdAt: { gte: new Date(Date.now() - 60_000) } },
        orderBy: { createdAt: 'asc' },
      });
      expect(exports.map((e) => e.entityId)).toEqual(expect.arrayContaining(['organizations', 'platform-audit']));
      const org = exports.find((e) => e.entityId === 'organizations' && e.actorPlatformUserId === viewer.id);
      expect(org?.metadata).toMatchObject({ rows: 1, filters: { search: t.code } });

      const config = h.app.get<AppConfig>(APP_CONFIG);
      const max = config.EXPORT_MAX_ROWS;
      config.EXPORT_MAX_ROWS = 1;
      try {
        for (const path of ['/tenants/export.csv', '/audit/export.csv', '/usage/export.csv']) {
          const r = await get(path).expect(400);
          expect(r.body.error).toMatchObject({
            code: 'VALIDATION_FAILED',
            details: { reason: 'TOO_MANY_ROWS', max: 1 },
          });
        }
        await get(`/tenants/export.csv?search=${t.code}`).expect(200); // exactly at the cap is fine
      } finally {
        config.EXPORT_MAX_ROWS = max;
      }
    });
  });

  // ── E9 ──
  describe('E9 reasons on release and maintenance changes', () => {
    it('app-version and maintenance writes need a reason of at least 5 characters', async () => {
      const release = {
        platform: 'android',
        versionName: '9.9.9',
        buildNumber: 99_999,
        storeUrl: 'https://play.google.com/store/apps/details?id=com.sumago.beatplan',
      };
      for (const reason of [undefined, '', 'abc']) {
        const r = await post('/app-versions', { ...release, reason }).expect(400);
        expect(r.body.error.code).toBe('VALIDATION_FAILED');
        expect(r.body.error.details.map((d: { path: string }) => d.path)).toContain('reason');
      }
      await patch(`/app-versions/${randomUUID()}`, { releaseNotes: 'Notes' }).expect(400);
      await patch(`/app-versions/${randomUUID()}`, { releaseNotes: 'Notes', reason: 'Add notes' }).expect(404);
      const window = {
        scope: 'GLOBAL',
        platforms: ['web'],
        message: { en: 'Future window' },
        startsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        allowLogin: true,
      };
      await post('/maintenance/enable', window).expect(400);
      await post('/maintenance/enable', { ...window, reason: 'abcd' }).expect(400);
      const w = await post('/maintenance/enable', { ...window, reason: 'Planned upgrade' }).expect(200);
      await post('/maintenance/disable', { id: w.body.data.id }).expect(400);
      await post('/maintenance/disable', { id: w.body.data.id, reason: 'Cancelled upgrade' }).expect(200);
      const audit = await h.owner.platformAuditLog.findMany({
        where: { entityId: w.body.data.id },
        orderBy: { createdAt: 'asc' },
        select: { reason: true },
      });
      expect(audit.map((a) => a.reason)).toEqual(['Planned upgrade', 'Cancelled upgrade']);
    });
  });
});
