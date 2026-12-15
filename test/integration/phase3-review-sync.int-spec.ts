/**
 * Phase 3 review — sync / bootstrap / admin fixes against real PostgreSQL:
 *  Da  inactive subscription: push → BLOCKED_BY_POLICY / SUBSCRIPTION_EXPIRED (not recorded), bootstrap
 *      tenant.subscriptionActive=false and modules=[]
 *  Db  an already processed operation is a duplicate even when its module is switched off since; parallel re-sends
 *      of a new operation never come back REJECTED (advisory lock per tenant + operationId)
 *  D1  GET /admin/roles (ORG_ADMIN) → live roles {key, name, channel} sorted by name
 *  D7  pull with an inactive subscription → 403 SUBSCRIPTION_EXPIRED (own code, every dataset)
 *  S-L10 masters / terminology pull: allowed while the subscription is active, SUBSCRIPTION_EXPIRED otherwise
 *  S-L1 IsoDate refuses impossible calendar dates (2027-02-30) with 400 VALIDATION_FAILED
 */
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  type Session,
  seedTestTenant,
  syncOp,
  webOtpLogin,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 review — sync, bootstrap, admin roles, dates', () => {
  let h: Harness;
  let sa: SA;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
  });
  afterAll(async () => h.close());

  const push = (s: Session, operations: unknown[]) =>
    h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations });
  const pull = (s: Session, dataset: string) =>
    h.http().get(`${api}/mobile/sync/pull`).query({ dataset }).set(s.headers);
  type Boot = { tenant: { subscriptionActive: boolean }; modules: string[] };
  const bootstrap = async (s: Session): Promise<Boot> =>
    (await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data as Boot;
  const customerOp = (name: string) => syncOp({ entity: 'customer', op: 'CREATE', payload: { name, category: 'A' } });

  /** Ends the subscription without touching the organization status (still ACTIVE → guards let requests through). */
  const lapse = async (tenantId: string) => {
    await h.owner.tenantSubscription.updateMany({ where: { tenantId }, data: { status: 'EXPIRED' } });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { entitlementVersion: { increment: 1 } } });
  };
  const restore = async (tenantId: string) => {
    await h.owner.tenantSubscription.updateMany({ where: { tenantId }, data: { status: 'ACTIVE' } });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { entitlementVersion: { increment: 1 } } });
  };

  it('Da: inactive subscription → push BLOCKED_BY_POLICY / SUBSCRIPTION_EXPIRED, not recorded; succeeds after renewal', async () => {
    const T = await seedTestTenant(h, 'RSA');
    const s = await login(h, T.code);
    const active = await bootstrap(s);
    expect(active.tenant.subscriptionActive).toBe(true);
    expect(active.modules).toContain('customers');

    await lapse(T.tenantId);
    const boot = await bootstrap(s);
    expect(boot.tenant.subscriptionActive).toBe(false);
    expect(boot.modules).toEqual([]);

    const op = customerOp('Lapsed Store');
    const r = await push(s, [op]).expect(200);
    expect(r.body.data.results[0]).toMatchObject({
      operationId: op.operationId,
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'SUBSCRIPTION_EXPIRED' },
    });
    expect(
      await h.owner.processedSyncOperation.count({ where: { tenantId: T.tenantId, operationId: op.operationId } }),
    ).toBe(0);
    expect(await h.owner.customer.count({ where: { tenantId: T.tenantId, id: op.entityId } })).toBe(0);

    await restore(T.tenantId);
    const again = await push(s, [op]).expect(200);
    expect(again.body.data.results[0].status).toBe('ACCEPTED');
  });

  it('D7 + S-L10: pull with an inactive subscription → 403 SUBSCRIPTION_EXPIRED for module and core datasets', async () => {
    const T = await seedTestTenant(h, 'RSB');
    const s = await login(h, T.code);
    for (const ds of ['masters', 'terminology', 'customers']) expect((await pull(s, ds)).status).toBe(200);
    await lapse(T.tenantId);
    for (const ds of ['masters', 'terminology', 'customers', 'visits', 'attendance']) {
      const r = await pull(s, ds);
      expect(r.status, ds).toBe(403);
      expect(r.body.error.code, ds).toBe('SUBSCRIPTION_EXPIRED');
    }
    await restore(T.tenantId);
    expect((await pull(s, 'masters')).status).toBe(200);
  });

  it('Db: an operation processed earlier is DUPLICATE_ALREADY_PROCESSED even after its module was switched off', async () => {
    const T = await seedTestTenant(h, 'RSC');
    const s = await login(h, T.code);
    const op = customerOp('Early Store');
    expect((await push(s, [op]).expect(200)).body.data.results[0].status).toBe('ACCEPTED');
    await h
      .http()
      .put(`${api}/platform/tenants/${T.tenantId}/entitlements/overrides`)
      .set(sa.headers)
      .send({
        overrides: [{ featureKey: 'customers', enabled: false }],
        force: true,
        remediationPlan: 'Customers paused for a duplicate test',
        reason: 'Pause customers',
      })
      .expect(200);
    const dup = await push(s, [op]).expect(200);
    expect(dup.body.data.results[0]).toMatchObject({ status: 'DUPLICATE_ALREADY_PROCESSED', serverVersion: 1 });
    // A NEW operation of the switched-off module is still held back.
    const fresh = await push(s, [customerOp('Late Store')]).expect(200);
    expect(fresh.body.data.results[0]).toMatchObject({
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'MODULE_NOT_ENABLED' },
    });
  });

  it('Db: parallel re-sends of one new operation → exactly one ACCEPTED, every other copy DUPLICATE_ALREADY_PROCESSED', async () => {
    const T = await seedTestTenant(h, 'RSD');
    const s = await login(h, T.code);
    for (let round = 0; round < 3; round++) {
      const op = customerOp(`Parallel ${round}`);
      const rs = await Promise.all(Array.from({ length: 6 }, () => push(s, [op])));
      const statuses = rs.map((r) =>
        r.status === 200 ? (r.body.data.results[0].status as string) : `HTTP_${r.status}`,
      );
      expect(statuses.filter((x) => x === 'ACCEPTED')).toHaveLength(1);
      expect(statuses.filter((x) => x === 'DUPLICATE_ALREADY_PROCESSED')).toHaveLength(5);
      expect(
        await h.owner.processedSyncOperation.count({ where: { tenantId: T.tenantId, operationId: op.operationId } }),
      ).toBe(1);
      expect(await h.owner.customer.count({ where: { tenantId: T.tenantId, id: op.entityId } })).toBe(1);
    }
  });

  it('D1: GET /admin/roles lists live roles (Phase 4 row incl. channel) sorted by name; role.record.view only; own tenant only', async () => {
    const body = wizardPayload();
    const created = await h.http().post(`${api}/platform/tenants`).set(sa.headers).send(body).expect(200);
    const tenantId = created.body.data.tenant.id as string;
    await h.owner.role.create({
      data: { tenantId, key: 'ZZ_DELETED', name: 'AAA deleted role', permissionKeys: [], deletedAt: new Date() },
    });
    const other = await seedTestTenant(h, 'RSE');
    const admin = await webOtpLogin(h, body.company.code, '9000000001');
    const r = await h.http().get(`${api}/admin/roles`).set(admin.headers).expect(200);
    const rows = r.body.data as { key: string; name: string; channel: string; confirmedChannel: string | null }[];
    expect(rows.map((x) => x.key)).toEqual(expect.arrayContaining(['ORG_ADMIN', 'FIELD_EMPLOYEE']));
    expect(rows.map((x) => x.key)).not.toContain('ZZ_DELETED');
    // Phase 4 contract §3 row; `channel` (= confirmedChannel ?? NONE) kept for the D1 role pickers.
    for (const x of rows) {
      expect(Object.keys(x).sort()).toEqual(
        [
          'calculatedChannel',
          'channel',
          'confirmedAt',
          'confirmedBy',
          'confirmedChannel',
          'dataScope',
          'description',
          'id',
          'isSystem',
          'key',
          'name',
          'overrideCount',
          'permissionCount',
          'policyPriority',
          'scopeMaxDepth',
          'status',
          'templateKey',
          'updatedAt',
          'userCount',
          'version',
        ].sort(),
      );
      expect(x.channel).toBe(x.confirmedChannel ?? 'NONE');
    }
    const names = rows.map((x) => x.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    const otherKeys = await h.owner.role.findMany({ where: { tenantId: other.tenantId }, select: { id: true } });
    expect(otherKeys.length).toBeGreaterThan(0);
    expect(await h.owner.role.count({ where: { tenantId, deletedAt: null } })).toBe(rows.length);

    // A field user (mobile, no ORG_ADMIN) is refused.
    const field = await login(h, other.code);
    expect((await h.http().get(`${api}/admin/roles`).set(field.headers)).status).toBe(403);
  });

  it('S-L1: an impossible calendar date is 400 VALIDATION_FAILED; a real one is accepted', async () => {
    const bad = await h.http().get(`${api}/platform/audit-logs`).query({ from: '2027-02-30' }).set(sa.headers);
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(bad.body.error.details)).toContain('Expected a valid YYYY-MM-DD date');
    await h.http().get(`${api}/platform/audit-logs`).query({ from: '2028-02-29' }).set(sa.headers).expect(200);
    expect(
      (await h.http().get(`${api}/platform/audit-logs`).query({ from: '2027-02-29' }).set(sa.headers)).status,
    ).toBe(400);
  });
});
