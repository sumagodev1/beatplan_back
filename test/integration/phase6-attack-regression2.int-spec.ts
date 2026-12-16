/**
 * Phase 6 security regression part 2 (ported from the audit's attack specs, review 2026-12-16): removed approver
 * detail, concurrent replays, quota race, CSV formulas, forms scope, export scope = view ∩ export.
 */
import { randomUUID } from 'node:crypto';
import { act, createRule, newAsset, req, setupAsset, transition } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const L = (en: string) => ({ en });
const KEYS = ['view', 'create', 'update'].map((a) => `entity.asset.${a}`);

describeDb('Phase 6 security regression (audit attack specs, part 2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let manager: WebSession;
  let field: Session;
  const note = (ok: boolean, msg: string) => expect(ok, msg).toBe(true);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'ATK6C');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, admin, { rule: false });
    await createRule(h, admin, 'asset_high', 5000);
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', KEYS);
    await grantToRole(h, A.tenantId, 'MANAGER', [...KEYS, 'approval.delegation.manage']);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', [...KEYS, 'entity.asset.export']);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  it('a revoked delegate (REMOVED approver) keeps reading the request and the live record', async () => {
    const m2 = await req(h, 'post', '/admin/users', admin, {
      employeeCode: `M2-${randomUUID().slice(0, 6)}`,
      name: 'Second Manager',
      mobile: '9811100011',
      roleKeys: ['MANAGER'],
    }).expect(200);
    const m2Id = m2.body.data.id as string;
    // Not on the requester's chain (so never a ROUTE approver): an extra ORG-scope approver role makes them an
    // eligible delegate, and the DELEGATED row is their only link to the request.
    const actRole = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: `ACT_ALL_${randomUUID().slice(0, 4)}`,
        name: 'Approve anywhere',
        permissionKeys: ['approval.request.act', 'approval.inbox.view'],
        status: 'ACTIVE',
        dataScope: 'ORG',
        calculatedChannel: 'BOTH',
        confirmedChannel: 'BOTH',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: m2Id, roleId: actRole.id } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    const m2s = await webOtpLogin(h, A.code, '9811100011');
    const d = await req(h, 'post', '/approvals/delegations', manager, {
      toUserId: m2Id,
      startsOn: A.today,
      endsOn: A.today,
      reason: 'leave',
    }).expect(201);
    const p = await newAsset(h, field, 9100);
    const t = await transition(h, field, p.id, 'issue', p.version).expect(201);
    const id = t.body.data.record.pendingApprovalRequestId as string;
    const before = await req(h, 'get', `/approvals/requests/${id}`, m2s);
    note(before.status === 200, `control: active delegate reads detail → ${before.status}`);
    await req(h, 'post', `/approvals/delegations/${d.body.data.id}/revoke`, manager, { reason: 'back' }).expect(201);
    const after = await req(h, 'get', `/approvals/requests/${id}`, m2s);
    note(after.status === 404, `revoked delegate still reads request + record.data → ${after.status}`);
    await act(h, manager, id, 'APPROVE', 1).expect(201);
  });

  it('concurrent duplicate operationId: transition and approval act answer a replay, never 409/500', async () => {
    const r = await newAsset(h, field, 10);
    const op = randomUUID();
    const body = { transition: 'issue', version: r.version, operationId: op };
    const [a, b] = await Promise.all([
      req(h, 'post', `/entities/asset/records/${r.id}/transitions`, field, body),
      req(h, 'post', `/entities/asset/records/${r.id}/transitions`, field, body),
    ]);
    note(
      [a.status, b.status].every((s) => s === 201),
      `concurrent same-operationId transition → ${a.status}/${b.status} ${JSON.stringify(b.body.error ?? a.body.error ?? {})}`,
    );
    const p = await newAsset(h, field, 9000);
    const t = await transition(h, field, p.id, 'issue', p.version).expect(201);
    const id = t.body.data.record.pendingApprovalRequestId as string;
    const aop = randomUUID();
    const ab = { action: 'APPROVE', version: 1, operationId: aop };
    const [x, y] = await Promise.all([
      req(h, 'post', `/approvals/requests/${id}/actions`, manager, ab),
      req(h, 'post', `/approvals/requests/${id}/actions`, manager, ab),
    ]);
    note(
      [x.status, y.status].every((s) => s === 201),
      `concurrent same-operationId approval → ${x.status}/${y.status}`,
    );
  });

  it('quota race: concurrent entity creates never exceed max_custom_entities', async () => {
    const existing = await h.owner.dynamicEntity.count({ where: { tenantId: A.tenantId } });
    const limit = existing + 3;
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'max_custom_entities', limitValue: limit },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const n = 12;
    const res = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        req(h, 'post', '/admin/studio/entities', admin, {
          key: `q_${i}_${randomUUID().slice(0, 4)}`,
          labels: L('q'),
          pluralLabels: L('q'),
          reason: 'q',
        }),
      ),
    );
    const total = await h.owner.dynamicEntity.count({ where: { tenantId: A.tenantId } });
    const codes = res.map((r) => r.status);
    note(
      total === limit,
      `quota race: ${total} entities exist (limit ${limit}) statuses=${[...new Set(codes)].join(',')}`,
    );
    expect(codes.filter((c) => c === 201)).toHaveLength(3);
    await h.owner.tenantEntitlementOverride.deleteMany({
      where: { tenantId: A.tenantId, featureKey: 'max_custom_entities' },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
  });

  it('CSV export neutralises formulas in titles and values', async () => {
    const r = await req(h, 'post', '/entities/asset/records', admin, {
      data: { assetTag: `=HYPERLINK("http://x")`, name: '@SUM(1+1)', amount: 1 },
    });
    if (r.status !== 201) {
      note(false, `formula record refused ${r.status}`);
      return;
    }
    const csv = await req(h, 'get', '/entities/asset/records/export.csv', admin).expect(200);
    const line = csv.text.split('\r\n').find((l) => l.includes('HYPERLINK'))!;
    note(!/(^|,)"?[=@+-]/.test(line.replace(/^[^,]*,/, '')), `unescaped formula in export: ${line}`);
  });

  it('forms: entity-purpose form schemas listed to users without entity view; customerId outside scope accepted', async () => {
    await req(h, 'post', '/admin/studio/forms', admin, {
      key: 'asset_audit',
      labels: L('Asset audit'),
      purpose: 'entity',
      entityKey: 'asset',
      schema: { schemaVersion: 1, fields: [{ key: 'ok', type: 'checkbox', labels: L('OK') }] },
      reason: 'f',
    }).expect(201);
    await req(h, 'post', '/admin/studio/forms/asset_audit/publish', admin, { version: 1, reason: 'go' }).expect(201);
    // A role with form.submission.create but no asset view.
    await h.owner.role.updateMany({
      where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' },
      data: { permissionKeys: { push: 'form.submission.create' } },
    });
    await h.owner.$executeRawUnsafe(
      `UPDATE roles SET permission_keys = array_remove(array_remove(array_remove(permission_keys, 'entity.asset.view'), 'entity.asset.create'), 'entity.asset.update') WHERE tenant_id = '${A.tenantId}' AND key = 'FIELD_EMPLOYEE'`,
    );
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    field = await login(h, A.code);
    const list = await req(h, 'get', '/forms', field);
    const keys = (list.body.data ?? []).map((f: { key: string }) => f.key);
    note(!keys.includes('asset_audit'), `entity form listed without entity view (${list.status})`);
  });
  it('export with OWN export scope + ORG view scope exports only own records', async () => {
    const E = await seedTestTenant(h, 'ATK6E');
    let eAdmin = await webLogin(h, E.code, E.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, eAdmin, { rule: false });
    const keys = ['view', 'create', 'update'].map((a) => `entity.asset.${a}`);
    await grantToRole(h, E.tenantId, 'ORG_ADMIN', keys);
    // Manager: own role (REPORTING_SUBTREE) gets export; an extra ORG role gets view only.
    await grantToRole(h, E.tenantId, 'MANAGER', [...keys, 'entity.asset.export']);
    const role = await h.owner.role.create({
      data: {
        tenantId: E.tenantId,
        key: `VIEWALL_${randomUUID().slice(0, 4)}`,
        name: 'View all',
        permissionKeys: ['entity.asset.view'],
        status: 'ACTIVE',
        dataScope: 'ORG',
        calculatedChannel: 'BOTH',
        confirmedChannel: 'BOTH',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: E.tenantId, userId: E.managerId, roleId: role.id } });
    await h.owner.tenant.update({ where: { id: E.tenantId }, data: { authzVersion: { increment: 1 } } });
    eAdmin = await webLogin(h, E.code, E.adminEmail, DEMO_PASSWORD);
    const mine = await newAsset(h, eAdmin, 1); // admin's record: outside the manager's subtree
    const eManager = await webLogin(h, E.code, '9876543211');
    const csv = await req(h, 'get', '/entities/asset/records/export.csv', eManager).expect(200);
    expect(csv.text.includes(mine.id)).toBe(false);
  });
});
