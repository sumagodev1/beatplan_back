import { randomUUID } from 'node:crypto';
import { todayIn } from '../../src/common/dates.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  runJobAndWait,
  type Session,
  seedTestTenant,
  syncOp,
  webOtpLogin,
  wizardPayload,
} from '../support/harness.js';

import { buildChain } from '../support/hierarchy.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 — entitlements and quotas: module blocking, user quotas, overrides, level quotas, usage', () => {
  let h: Harness;
  let sa: SA;
  let viewer: SA;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
  });
  afterAll(async () => h.close());

  const platform = {
    get: (path: string, who: SA = sa) => h.http().get(`${api}/platform${path}`).set(who.headers),
    put: (path: string, body: object, who: SA = sa) =>
      h.http().put(`${api}/platform${path}`).set(who.headers).send(body),
  };
  const pull = (s: Session, dataset: string) =>
    h.http().get(`${api}/mobile/sync/pull`).query({ dataset }).set(s.headers);
  const push = (s: Session, operations: unknown[]) =>
    h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations });
  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const body = wizardPayload(over);
    const r = await h.http().post(`${api}/platform/tenants`).set(sa.headers).send(body).expect(200);
    return { id: r.body.data.tenant.id as string, code: body.company.code };
  };

  it('disabling a module blocks its routes (403 MODULE_NOT_ENABLED), sync ops and bootstrap; re-enabling restores', async () => {
    const T = await seedTestTenant(h, 'ENT');
    const s = await login(h, T.code);
    await pull(s, 'visits').expect(200);
    const boot = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);
    expect(boot.body.data.modules).toEqual(expect.arrayContaining(['visits', 'customers', 'attendance']));
    expect(boot.body.data.tenant.branding).toEqual({
      primaryColor: '#0F5C57',
      secondaryColor: null,
      logoUrl: null,
      appName: null,
    });

    const off = await platform
      .put(`/tenants/${T.tenantId}/entitlements/overrides`, {
        overrides: [{ featureKey: 'visits', enabled: false }],
        force: true,
        remediationPlan: 'Customer pauses field visits for the quarter',
        reason: 'Customer paused visits',
      })
      .expect(200);
    expect(off.body.data.changedKeys).toEqual(['visits']);
    expect(off.body.data.entitlements.items.find((i: { key: string }) => i.key === 'visits')).toMatchObject({
      enabled: false,
      source: 'OVERRIDE',
    });

    const blocked = await pull(s, 'visits').expect(403);
    expect(blocked.body.error.code).toBe('MODULE_NOT_ENABLED');
    expect(blocked.body.error.details).toMatchObject({ key: 'visits', upgradeHint: true });
    await pull(s, 'masters').expect(200);
    await pull(s, 'customers').expect(200);
    // Unknown dataset still fails validation (the guard does not swallow it).
    expect((await pull(s, 'constructor').expect(400)).body.error.code).toBe('VALIDATION_FAILED');

    const visitOp = syncOp({
      entity: 'visit',
      entityId: T.visitIds[0],
      op: 'UPDATE',
      baseVersion: 1,
      payload: { notes: 'x' },
    });
    const customerOp = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Module Store', category: 'B' } });
    const r = await push(s, [visitOp, customerOp]).expect(200);
    expect(r.body.data.results[0]).toMatchObject({
      operationId: visitOp.operationId,
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'MODULE_NOT_ENABLED' },
    });
    expect(r.body.data.results[1]).toMatchObject({ status: 'ACCEPTED' });
    const boot2 = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);
    expect(boot2.body.data.modules).not.toContain('visits');
    expect(boot2.body.data.tenant.configVersion).toBeGreaterThan(boot.body.data.tenant.configVersion);

    await platform
      .put(`/tenants/${T.tenantId}/entitlements/overrides`, {
        overrides: [{ featureKey: 'visits', remove: true }],
        reason: 'Visits resumed',
      })
      .expect(200);
    await pull(s, 'visits').expect(200);
    // The blocked operation was not recorded: the device retries it and it is processed now.
    const retry = await push(s, [visitOp]).expect(200);
    expect(retry.body.data.results[0].status).toBe('ACCEPTED');

    const hist = await platform
      .get(`/tenants/${T.tenantId}/entitlements/history?featureKey=visits`, viewer)
      .expect(200);
    expect(hist.body.data.map((x: { next: unknown }) => x.next)).toEqual([{ enabled: true }, { enabled: false }]);
    expect(hist.body.pagination.total).toBe(2);
  });

  it('user creation enforces the plan user limit (USER_LIMIT_EXCEEDED), depth and level quotas', async () => {
    const t = await onboard({
      subscription: {
        quotas: { maxUsers: 3 },
        levelQuotas: [{ treeKey: 'ORG_REPORTING', levelOrder: 2, maxUsersInLevel: 1 }],
      },
    });
    const admin = await webOtpLogin(h, t.code, '9000000001');
    const create = (n: number, placement?: object) =>
      h
        .http()
        .post(`${api}/admin/users`)
        .set(admin.headers)
        .send({
          employeeCode: `E-${n}`,
          name: `User ${n}`,
          mobile: `98000000${String(n).padStart(2, '0')}`,
          roleKeys: ['FIELD_EMPLOYEE'],
          ...(placement ? { placement } : {}),
        });

    // Phase 5: a person's level is the level of their node; the plan depth limits the number of levels.
    const [, region] = await buildChain(h, admin.headers);
    const u1 = await create(1, { nodeId: region }).expect(200);
    expect(u1.body.data).toMatchObject({
      roleKeys: ['FIELD_EMPLOYEE'],
      level: { treeKey: 'ORG_REPORTING', levelOrder: 2 },
    });
    const lvl = await create(2, { nodeId: region }).expect(409);
    expect(lvl.body.error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      details: { quota: 'maxUsersInLevel', limit: 1, current: 2, upgradeHint: true },
    });
    const legacy = await h
      .http()
      .post(`${api}/admin/users`)
      .set(admin.headers)
      .send({
        employeeCode: 'E-L',
        name: 'Legacy',
        mobile: '9800000077',
        roleKeys: ['FIELD_EMPLOYEE'],
        level: { treeKey: 'ORG_REPORTING', levelOrder: 2 },
      })
      .expect(400);
    expect(legacy.body.error.details[0]).toMatchObject({ path: 'level', reason: 'USE_HIERARCHY' });
    const addLevel = (key: string) =>
      h
        .http()
        .post(`${api}/admin/hierarchy/trees/ORG_REPORTING/levels`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ key, labels: { en: key }, reason: 'deeper' });
    await addLevel('L4').expect(200);
    await addLevel('L5').expect(200);
    const deep = await addLevel('L6').expect(409);
    expect(deep.body.error).toMatchObject({ code: 'HIERARCHY_LIMIT_EXCEEDED', details: { limit: 5 } });
    await create(4).expect(200); // admin + 2 users = 3
    const full = await create(5).expect(409);
    expect(full.body.error).toMatchObject({
      code: 'USER_LIMIT_EXCEEDED',
      details: { key: 'max_users', limit: 3, used: 3, upgradeHint: true },
    });
    const dup = await create(1).expect(409);
    expect(dup.body.error.code).toMatch(/DUPLICATE|USER_LIMIT_EXCEEDED/);
    const badRole = await h
      .http()
      .post(`${api}/admin/users`)
      .set(admin.headers)
      .send({ employeeCode: 'E-X', name: 'X', mobile: '9800000099', roleKeys: ['NOPE'] });
    expect(badRole.status).toBeGreaterThanOrEqual(400);

    const list = await h.http().get(`${api}/admin/users?search=User`).set(admin.headers).expect(200);
    expect(list.body.pagination.total).toBe(2);
    const own = await h.http().get(`${api}/admin/entitlements`).set(admin.headers).expect(200);
    expect(own.body.data).toMatchObject({ planKey: 'GROWTH', subscriptionActive: true, usage: { activeUsers: 3 } });
    expect(own.body.data.items.find((i: { key: string }) => i.key === 'max_users')).toMatchObject({
      limit: 3,
      used: 3,
      source: 'OVERRIDE',
    });
    expect(own.body.data.levelQuotas).toEqual([
      expect.objectContaining({ treeKey: 'ORG_REPORTING', levelOrder: 2, maxUsersInLevel: 1, usersAtLevel: 1 }),
    ]);

    // A field user is not an Org Admin.
    const T = await seedTestTenant(h, 'ENU');
    const field = await login(h, T.code);
    await h.http().get(`${api}/admin/users`).set(field.headers).expect(403);
  });

  it('overrides below usage are refused with a preflight unless forced; invalid overrides are rejected', async () => {
    const t = await onboard();
    const admin = await webOtpLogin(h, t.code, '9000000001');
    for (const n of [1, 2]) {
      await h
        .http()
        .post(`${api}/admin/users`)
        .set(admin.headers)
        .send({ employeeCode: `P-${n}`, name: `P ${n}`, mobile: `97000000${n}0`, roleKeys: ['FIELD_EMPLOYEE'] })
        .expect(200);
    }
    const body = { overrides: [{ featureKey: 'max_users', limitValue: 2 }], reason: 'Contract reduced' };
    const refused = await platform.put(`/tenants/${t.id}/entitlements/overrides`, body).expect(409);
    expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
    expect(refused.body.error.details.preflight.violations[0]).toMatchObject({
      featureKey: 'max_users',
      used: 3,
      currentLimit: 100,
      newLimit: 2,
    });
    const before = await platform.get(`/tenants/${t.id}/entitlements`).expect(200);
    expect(before.body.data.items.find((i: { key: string }) => i.key === 'max_users').limit).toBe(100);

    await platform.put(`/tenants/${t.id}/entitlements/overrides`, body, viewer).expect(403);
    const forced = await platform
      .put(`/tenants/${t.id}/entitlements/overrides`, {
        ...body,
        force: true,
        remediationPlan: 'Customer deactivates one user this week',
      })
      .expect(200);
    expect(forced.body.data.preflight.ok).toBe(false);
    expect(forced.body.data.entitlements.items.find((i: { key: string }) => i.key === 'max_users')).toMatchObject({
      limit: 2,
      used: 3,
      source: 'OVERRIDE',
    });

    for (const bad of [
      { featureKey: 'nope', enabled: true },
      { featureKey: 'visits', limitValue: 3 },
      { featureKey: 'max_users', enabled: true },
      { featureKey: 'max_users' },
    ]) {
      const r = await platform
        .put(`/tenants/${t.id}/entitlements/overrides`, { overrides: [bad], reason: 'Bad override' })
        .expect(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
    }
    const unlimited = await platform
      .put(`/tenants/${t.id}/entitlements/overrides`, {
        overrides: [{ featureKey: 'max_users', unlimited: true }],
        reason: 'Enterprise deal',
      })
      .expect(200);
    expect(unlimited.body.data.entitlements.items.find((i: { key: string }) => i.key === 'max_users').limit).toBeNull();
  });

  it('level quotas: replace the set, depth checked against the plan, quota never below current users', async () => {
    const t = await onboard();
    const deep = await platform
      .put(`/tenants/${t.id}/quotas`, {
        quotas: [{ treeKey: 'ORG_REPORTING', levelOrder: 6, maxUsersInLevel: 3 }],
        reason: 'Six levels',
      })
      .expect(409);
    expect(deep.body.error.code).toBe('HIERARCHY_LIMIT_EXCEEDED');
    const ok = await platform
      .put(`/tenants/${t.id}/quotas`, {
        quotas: [
          { treeKey: 'ORG_REPORTING', levelOrder: 1, maxUsersInLevel: 1 },
          { treeKey: 'TERRITORY', levelOrder: 3, maxChildNodes: 40 },
        ],
        reason: 'Initial quotas',
      })
      .expect(200);
    expect(ok.body.data).toHaveLength(2);
    expect(ok.body.data[0]).toMatchObject({
      treeKey: 'ORG_REPORTING',
      levelOrder: 1,
      levelName: null,
      usersAtLevel: 0,
    });
    const dupe = await platform
      .put(`/tenants/${t.id}/quotas`, {
        quotas: [
          { treeKey: 'TERRITORY', levelOrder: 3 },
          { treeKey: 'TERRITORY', levelOrder: 3 },
        ],
        reason: 'Duplicate',
      })
      .expect(400);
    expect(dupe.body.error.code).toBe('VALIDATION_FAILED');
    expect((await platform.get(`/tenants/${t.id}/quotas`, viewer).expect(200)).body.data).toHaveLength(2);
    const snap = await h.owner.tenantConfigSnapshot.findFirst({
      where: { tenantId: t.id, changeType: 'quotas.levels' },
    });
    expect(snap).not.toBeNull();
  });

  it('usage and dashboard endpoints; tenant tokens and unknown tenants are refused', async () => {
    const T = await seedTestTenant(h, 'DSH');
    await login(h, T.code);
    // D4: manual runs are asynchronous — wait for the run to finish.
    const run = await runJobAndWait(h, sa.headers, 'usage.metering', {
      tenantId: T.tenantId,
      asOf: todayIn('Asia/Kolkata'),
      reason: 'Dashboard test',
    });
    expect(run.body.data.status).toBe('SUCCEEDED');
    const usage = await platform.get(`/tenants/${T.tenantId}/usage`, viewer).expect(200);
    expect(usage.body.data.current).toMatchObject({ activeUsers: expect.any(Number) });
    const dash = await platform.get('/dashboard', viewer).expect(200);
    expect(dash.body.data.tenantsByStatus.ACTIVE).toBeGreaterThan(0);
    expect(dash.body.data.subscriptionsByPlan.length).toBeGreaterThan(0);
    expect(dash.body.data.usage.billableActiveUsers).toBeGreaterThanOrEqual(1);

    await platform.get(`/tenants/${randomUUID()}/entitlements`).expect(404);
    const s = await login(h, T.code);
    await h.http().get(`${api}/platform/dashboard`).set({ Authorization: s.headers.Authorization }).expect(401);
  });
});
