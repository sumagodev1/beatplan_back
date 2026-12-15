/**
 * Phase 3 test-engineer — entitlement edges against real PostgreSQL:
 *  - the entitlement cache is invalidated by EVERY kind of change (override, immediate plan change, plan edit,
 *    add-on attach / remove, extend, catalogue feature deactivation, add-on catalogue edit): the very next tenant
 *    request after the change sees the new value (cache warmed first in the same API instance);
 *  - concurrent user creation at the quota edge (max_users and a level quota) never oversubscribes;
 *  - a sync operation held back by MODULE_NOT_ENABLED is processed exactly once after re-enabling, even when the
 *    phone re-sends it concurrently.
 */
import { randomUUID } from 'node:crypto';
import { addDays, todayIn } from '../../src/common/dates.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  type Session,
  seedTestTenant,
  syncOp,
  type WebSession,
  webOtpLogin,
  wizardPayload,
} from '../support/harness.js';

import { buildChain } from '../support/hierarchy.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 edges — entitlement cache, quota races, exactly-once resend', () => {
  let h: Harness;
  let sa: SA;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
  });
  afterAll(async () => h.close());

  const get = (path: string) => h.http().get(`${api}/platform${path}`).set(sa.headers);
  const post = (path: string, body: object) => h.http().post(`${api}/platform${path}`).set(sa.headers).send(body);
  const patch = (path: string, body: object) => h.http().patch(`${api}/platform${path}`).set(sa.headers).send(body);
  const put = (path: string, body: object) => h.http().put(`${api}/platform${path}`).set(sa.headers).send(body);
  const ok = async (r: Promise<{ status: number; body: unknown }> | { status: number; body: unknown }) => {
    const res = await r;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res as { status: number; body: { data: Record<string, unknown> } };
  };
  const pull = (s: Session, dataset: string) =>
    h.http().get(`${api}/mobile/sync/pull`).query({ dataset }).set(s.headers);
  const push = (s: Session, operations: unknown[]) =>
    h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations });
  const bootModules = async (s: Session) =>
    (await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data.modules as string[];
  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const body = wizardPayload(over);
    const r = await ok(h.http().post(`${api}/platform/tenants`).set(sa.headers).send(body));
    return { id: (r.body.data.tenant as { id: string }).id, code: body.company.code };
  };
  const createUser = (admin: WebSession, n: number, placement?: object, headers: Record<string, string> = {}) =>
    h
      .http()
      .post(`${api}/admin/users`)
      .set({ ...admin.headers, ...headers })
      .send({
        employeeCode: `RACE-${n}`,
        name: `Race ${n}`,
        mobile: `93${String(n).padStart(8, '0')}`,
        roleKeys: ['FIELD_EMPLOYEE'],
        ...(placement ? { placement } : {}),
      });

  const ALL_CYCLES = (amount: string) =>
    (['MONTHLY', 'QUARTERLY', 'ANNUAL'] as const).map((billingCycle) => ({ billingCycle, minLevels: 1, amount }));
  const BASE_ENTITLEMENTS = [
    { featureKey: 'customers', enabled: true },
    { featureKey: 'attendance', enabled: true },
    { featureKey: 'max_users', enabled: true, limitValue: 1000 },
    { featureKey: 'max_hierarchy_levels', enabled: true, limitValue: 15 },
    { featureKey: 'max_devices_per_user', enabled: true, limitValue: 50 },
  ];

  it('every change type invalidates the cached entitlements on the very next request', async () => {
    const T = await seedTestTenant(h, 'CCH'); // ENTERPRISE annual
    const s = await login(h, T.code);
    const force = { force: true, remediationPlan: 'Test: module switched off temporarily' };

    // 1. Super Admin override off / removed
    await pull(s, 'visits').expect(200); // warm
    await ok(
      put(`/tenants/${T.tenantId}/entitlements/overrides`, {
        overrides: [{ featureKey: 'visits', enabled: false }],
        ...force,
        reason: 'Cache test: override off',
      }),
    );
    expect((await pull(s, 'visits')).status).toBe(403);
    await ok(
      put(`/tenants/${T.tenantId}/entitlements/overrides`, {
        overrides: [{ featureKey: 'visits', remove: true }],
        reason: 'Cache test: override removed',
      }),
    );
    expect((await pull(s, 'visits')).status).toBe(200);

    // 2. IMMEDIATE plan change to a plan without visits, and back
    const planKey = `NOVIS${randomUUID().slice(0, 5).toUpperCase()}`;
    const plan = await ok(
      post('/plans', {
        key: planKey,
        name: 'No visits',
        tierOrder: 5,
        entitlements: BASE_ENTITLEMENTS,
        prices: ALL_CYCLES('100.00'),
        reason: 'Cache test plan',
      }),
    );
    const planId = plan.body.data.id as string;
    await ok(
      post(`/tenants/${T.tenantId}/subscription/change-plan`, {
        planKey,
        effective: 'IMMEDIATE',
        ...force,
        reason: 'Cache test: immediate change',
      }),
    );
    expect((await pull(s, 'visits')).status).toBe(403);

    // 3. Plan edit (applies at once to every organization on the plan)
    await ok(
      patch(`/plans/${planId}`, {
        entitlements: [...BASE_ENTITLEMENTS, { featureKey: 'visits', enabled: true }],
        reason: 'Cache test: plan gains visits',
      }),
    );
    expect((await pull(s, 'visits')).status).toBe(200);
    await ok(patch(`/plans/${planId}`, { entitlements: BASE_ENTITLEMENTS, reason: 'Cache test: plan loses visits' }));
    expect((await pull(s, 'visits')).status).toBe(403);

    // 4. Add-on attach / remove
    const addonKey = `VISITS_${randomUUID().slice(0, 5).toUpperCase()}`;
    await ok(
      post('/addons', {
        key: addonKey,
        name: 'Visits add-on',
        featureKey: 'visits',
        prices: { MONTHLY: '1.00' },
        reason: 'x',
      }),
    );
    const att = await ok(
      post(`/tenants/${T.tenantId}/subscription/addons`, { addonKey, reason: 'Cache test: add-on' }),
    );
    expect((await pull(s, 'visits')).status).toBe(200);
    const rowId = (att.body.data.addons as { id: string; addonKey: string }[]).find((a) => a.addonKey === addonKey)!.id;
    await ok(
      post(`/tenants/${T.tenantId}/subscription/addons/${rowId}/remove`, {
        reason: 'Cache test: add-on removed',
        force: true,
      }),
    );
    expect((await pull(s, 'visits')).status).toBe(403);

    // 5. Back to ENTERPRISE immediately
    await ok(
      post(`/tenants/${T.tenantId}/subscription/change-plan`, {
        planKey: 'ENTERPRISE',
        effective: 'IMMEDIATE',
        reason: 'Cache test: back',
      }),
    );
    expect((await pull(s, 'visits')).status).toBe(200);
    expect(await bootModules(s)).toContain('visits');
  });

  it('extending a lapsed subscription re-enables modules on the next request', async () => {
    const today = todayIn('Asia/Kolkata');
    const t = await onboard({ subscription: { trial: true, trialDays: 3, startDate: addDays(today, -4) } }); // ended yesterday
    const admin = await webOtpLogin(h, t.code, '9000000001');
    const view1 = await h.http().get(`${api}/admin/entitlements`).set(admin.headers).expect(200);
    expect(view1.body.data).toMatchObject({ subscriptionActive: false, modules: [] });
    await ok(post(`/tenants/${t.id}/subscription/extend`, { endDate: addDays(today, 10), reason: 'Trial extended' }));
    const view2 = await h.http().get(`${api}/admin/entitlements`).set(admin.headers).expect(200);
    expect(view2.body.data.subscriptionActive).toBe(true);
    expect(view2.body.data.modules).toContain('visits');
  });

  /**
   * BUG: PATCH /platform/features/:key {isActive:false} changes the effective entitlements of every organization
   * (inactive catalogue keys are ignored by the resolver) but bumps no entitlement_version and writes no history, so
   * cached checks (bootstrap modules, module guard) keep the old answer for up to 5 minutes while the Super Admin
   * entitlement view already shows the new one.
   */
  it('deactivating a catalogue feature is seen at once by cached checks (bootstrap = Super Admin view)', async () => {
    const key = `zz_mod_${randomUUID().slice(0, 6)}`;
    await ok(
      post('/features', {
        key,
        kind: 'MODULE',
        category: 'MODULE',
        labels: { en: 'Edge module' },
        reason: 'Edge test',
      }),
    );
    const T = await seedTestTenant(h, 'CFD');
    const s = await login(h, T.code);
    await ok(
      put(`/tenants/${T.tenantId}/entitlements/overrides`, {
        overrides: [{ featureKey: key, enabled: true }],
        reason: 'Enable edge module',
      }),
    );
    expect(await bootModules(s)).toContain(key); // warm
    await ok(patch(`/features/${key}`, { isActive: false, reason: 'Retire edge module' }));
    const platformView = (await get(`/tenants/${T.tenantId}/entitlements`).expect(200)).body.data.modules as string[];
    expect(platformView).not.toContain(key);
    expect(await bootModules(s)).not.toContain(key);
  });

  /**
   * BUG: PATCH /platform/addons/:id {limitIncrement} changes the effective limit of every organization holding the
   * add-on (the increment is read live from the catalogue) without entitlement_version bump / history, so the cached
   * user-quota check enforces a different limit than the Super Admin entitlement view shows.
   */
  it('editing an add-on increment: enforced limit (cached) = displayed limit (fresh)', async () => {
    const addonKey = `USERS5_${randomUUID().slice(0, 5).toUpperCase()}`;
    const created = await ok(
      post('/addons', {
        key: addonKey,
        name: '+5 users',
        featureKey: 'max_users',
        limitIncrement: 5,
        prices: { MONTHLY: '1.00' },
        reason: 'Edge test',
      }),
    );
    const t = await onboard({ subscription: { planKey: 'STARTER' } });
    // STARTER 25 + 5 = 30
    await ok(post(`/tenants/${t.id}/subscription/addons`, { addonKey, reason: 'Five more' }));
    const admin = await webOtpLogin(h, t.code, '9000000001');
    await h.owner.user.createMany({
      data: Array.from({ length: 29 }, (_, i) => ({
        tenantId: t.id,
        employeeCode: `AD-${i}`,
        name: `AD ${i}`,
        mobile: `92${String(i).padStart(8, '0')}`,
      })),
    });
    const full = await createUser(admin, 1).expect(409); // warms the cache at limit 30
    expect(full.body.error.details.limit).toBe(30);
    const before = (await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).entitlementVersion;
    await ok(patch(`/addons/${created.body.data.id as string}`, { limitIncrement: 10, reason: 'Bigger pack' }));
    const shown = (
      (await get(`/tenants/${t.id}/entitlements`).expect(200)).body.data.items as { key: string; limit: number }[]
    ).find((i) => i.key === 'max_users')!.limit;
    const enforced = await createUser(admin, 2);
    const enforcedLimit = enforced.status === 200 ? shown : enforced.body.error.details.limit;
    expect(enforcedLimit).toBe(shown);
    const after = (await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).entitlementVersion;
    if (shown !== 30) expect(after).toBeGreaterThan(before); // a changed effective value must bump the version
  });

  it('parallel user creation at the max_users edge never oversubscribes', async () => {
    const t = await onboard({ subscription: { quotas: { maxUsers: 3 } } });
    const admin = await webOtpLogin(h, t.code, '9000000001');
    await createUser(admin, 100).expect(200); // admin + 1 = 2 of 3
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => createUser(admin, 200 + i)));
    const codes = results.map((r) => (r.status === 200 ? 'OK' : (r.body.error.code as string)));
    expect(codes.filter((c) => c === 'OK')).toHaveLength(1);
    expect(codes.filter((c) => c === 'USER_LIMIT_EXCEEDED')).toHaveLength(7);
    expect(await h.owner.user.count({ where: { tenantId: t.id, status: 'ACTIVE' } })).toBe(3);
  });

  it('parallel user creation at a level quota edge never oversubscribes the level', async () => {
    const t = await onboard({
      subscription: { levelQuotas: [{ treeKey: 'ORG_REPORTING', levelOrder: 3, maxUsersInLevel: 2 }] },
    });
    const admin = await webOtpLogin(h, t.code, '9000000001');
    // Phase 5: the level is the level of the node the person is placed on (3rd level of the onboarded tree).
    const [, , leaf] = await buildChain(h, admin.headers);
    const placement = { nodeId: leaf };
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => createUser(admin, 300 + i, placement)));
    const codes = results.map((r) => (r.status === 200 ? 'OK' : (r.body.error.code as string)));
    expect(codes.filter((c) => c === 'OK')).toHaveLength(2);
    expect(codes.filter((c) => c === 'QUOTA_EXCEEDED')).toHaveLength(4);
    expect(await h.owner.nodeUserAssignment.count({ where: { tenantId: t.id, nodeId: leaf! } })).toBe(2);
    expect(await h.owner.user.count({ where: { tenantId: t.id, employeeCode: { startsWith: 'RACE-3' } } })).toBe(2);
  });

  it('the same Idempotency-Key sent twice in parallel creates one user', async () => {
    const t = await onboard();
    const admin = await webOtpLogin(h, t.code, '9000000001');
    const key = randomUUID();
    const rs = await Promise.all([
      createUser(admin, 400, undefined, { 'Idempotency-Key': key }),
      createUser(admin, 400, undefined, { 'Idempotency-Key': key }),
    ]);
    expect(rs.some((r) => r.status === 200)).toBe(true);
    for (const r of rs) expect([200, 409]).toContain(r.status);
    expect(await h.owner.user.count({ where: { tenantId: t.id, employeeCode: 'RACE-400' } })).toBe(1);
    const replay = await createUser(admin, 400, undefined, { 'Idempotency-Key': key });
    expect(replay.status).toBe(200);
  });

  it('an operation held by MODULE_NOT_ENABLED is processed exactly once after re-enabling, even if re-sent in parallel', async () => {
    const T = await seedTestTenant(h, 'XO1');
    const s = await login(h, T.code);
    await ok(
      put(`/tenants/${T.tenantId}/entitlements/overrides`, {
        overrides: [{ featureKey: 'customers', enabled: false }],
        force: true,
        remediationPlan: 'Customers module paused for a test',
        reason: 'Pause customers',
      }),
    );
    const op = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Held Store', category: 'B' } });
    const blocked = await push(s, [op]).expect(200);
    expect(blocked.body.data.results[0]).toMatchObject({
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'MODULE_NOT_ENABLED' },
    });
    // Not recorded while blocked: the phone keeps it.
    expect(
      await h.owner.processedSyncOperation.count({ where: { tenantId: T.tenantId, operationId: op.operationId } }),
    ).toBe(0);
    expect(await h.owner.customer.count({ where: { tenantId: T.tenantId, id: op.entityId } })).toBe(0);
    // Blocked again while still off (no state leak between attempts).
    expect((await push(s, [op]).expect(200)).body.data.results[0].status).toBe('BLOCKED_BY_POLICY');

    await ok(
      put(`/tenants/${T.tenantId}/entitlements/overrides`, {
        overrides: [{ featureKey: 'customers', remove: true }],
        reason: 'Resume customers',
      }),
    );
    const parallel = await Promise.all([push(s, [op]), push(s, [op]), push(s, [op]), push(s, [op]), push(s, [op])]);
    const statuses = parallel.map((r) =>
      r.status === 200 ? (r.body.data.results[0].status as string) : `HTTP_${r.status}`,
    );
    expect(statuses.filter((x) => x === 'ACCEPTED')).toHaveLength(1);
    // A concurrent copy must never come back REJECTED (the phone would mark a processed op FAILED). The interleaving
    // that produces REJECTED/DUPLICATE is timing-dependent here; sync-push.race.edge.spec.ts reproduces it exactly.
    for (const x of statuses) expect(['ACCEPTED', 'DUPLICATE_ALREADY_PROCESSED', 'RETRYABLE_FAILURE']).toContain(x);
    const later = await push(s, [op]).expect(200);
    expect(later.body.data.results[0].status).toBe('DUPLICATE_ALREADY_PROCESSED');
    expect(
      await h.owner.processedSyncOperation.count({ where: { tenantId: T.tenantId, operationId: op.operationId } }),
    ).toBe(1);
    expect(await h.owner.customer.count({ where: { tenantId: T.tenantId, id: op.entityId } })).toBe(1);
  });
});
