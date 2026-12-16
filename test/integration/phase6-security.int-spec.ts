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
  type WebSession,
} from '../support/harness.js';
import { placeUnder } from '../support/hierarchy.js';
import { grantToRole } from '../support/rbac.js';

const L = (en: string) => ({ en });
type S = { headers: Record<string, string> };

/**
 * Phase 6 security regression (BUILD_GUIDE Phase 6 exit, PHASE6 §9): privilege escalation through generated entity
 * permissions, studio by non-configurators, keys / ids of another organization, JSONLogic size / depth DoS, an
 * approver without the record in scope, and self-approval.
 */
describeDb('Phase 6 security regression', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let bAdmin: WebSession;
  let manager: WebSession;
  let field: Session;
  const roleOf = async (s: S, key: string) => {
    const roles = (await req(h, 'get', '/admin/roles', s).expect(200)).body.data as { id: string; key: string }[];
    const id = roles.find((r) => r.key === key)!.id;
    return (await req(h, 'get', `/admin/roles/${id}`, s).expect(200)).body.data as {
      id: string;
      version: number;
      permissionKeys: string[];
    };
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'SEC6');
    B = await seedTestTenant(h, 'SEC6B');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    bAdmin = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, admin, { rule: false });
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', [
      'entity.asset.view',
      'entity.asset.create',
      'entity.asset.update',
    ]);
    await grantToRole(h, A.tenantId, 'MANAGER', ['entity.asset.view', 'entity.asset.update']);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', ['entity.asset.view', 'entity.asset.create', 'entity.asset.update']);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  it('generated entity permissions never escalate: no studio, no other action, no other entity, no other org', async () => {
    // A role holding EVERY generated key of the entity still cannot reach the studio or the approval rules.
    const all = ['view', 'create', 'update', 'delete', 'export', 'import'].map((a) => `entity.asset.${a}`);
    await grantToRole(h, A.tenantId, 'MANAGER', all);
    manager = await webLogin(h, A.code, '9876543211');
    for (const path of [
      '/admin/studio/entities',
      '/admin/studio/workflows',
      '/admin/studio/approval-rules',
      '/admin/studio/forms',
    ]) {
      expect((await req(h, 'get', path, manager)).status).toBe(403);
    }
    await req(h, 'post', '/admin/studio/entities/asset/publish', manager, { version: 1, reason: 'x' }).expect(403);
    // The field role (view / create / update) cannot delete or export: each generated key is its own grant.
    const r = await newAsset(h, field, 10);
    await req(h, 'delete', `/entities/asset/records/${r.id}`, field, { version: r.version }).expect(403);
    await req(h, 'get', '/entities/asset/records/export.csv', field).expect(403);
    // Generated keys are not platform keys: a role cannot be given a made-up entity key or a platform-only key.
    const role = await roleOf(admin, 'FIELD_EMPLOYEE');
    for (const bad of ['entity.ghost.view', 'entity.asset.approve', 'tenant.record.manage']) {
      const res = await req(h, 'patch', `/admin/roles/${role.id}`, admin, {
        permissionKeys: [...role.permissionKeys, bad],
        reason: 'x',
        version: role.version,
      }).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    // Organization B has no "asset": A's generated keys do not exist there.
    const bField = await roleOf(bAdmin, 'FIELD_EMPLOYEE');
    await req(h, 'patch', `/admin/roles/${bField.id}`, bAdmin, {
      permissionKeys: [...bField.permissionKeys, 'entity.asset.view'],
      reason: 'x',
      version: bField.version,
    }).expect(400);
    // An entity key may not mint a key that looks like another namespace.
    const sneaky = await req(h, 'post', '/admin/studio/entities', admin, {
      key: 'approval.request',
      labels: L('x'),
      pluralLabels: L('x'),
      definition: { schema: { schemaVersion: 1, fields: [{ key: 'a', type: 'text', labels: L('A') }] } },
      reason: 'x',
    });
    expect([400, 404]).toContain(sneaky.status);
  });

  it('studio writes by non-configurators → 403; the CONFIGURATOR template holds the studio + rule keys only', async () => {
    const body = {
      key: 'mine',
      labels: L('x'),
      entityKey: 'asset',
      definition: { steps: [{ route: { type: 'LEVELS_UP', levels: 1 } }] },
      reason: 'x',
    };
    await req(h, 'post', '/admin/studio/approval-rules', manager, body).expect(403);
    await req(h, 'post', '/admin/studio/approval-rules/test', manager, {
      entityKey: 'asset',
      transition: 'issue',
      record: {},
      requesterUserId: A.userId,
    }).expect(403);
    await req(h, 'post', '/admin/studio/approval-rules', field, body).expect(403);
    await req(h, 'post', '/admin/studio/workflows', field, {
      key: 'x',
      labels: L('x'),
      definition: {},
      reason: 'x',
    }).expect(403);
    const tpl = await req(h, 'post', '/admin/roles/from-template', admin, {
      templateKey: 'CONFIGURATOR',
      key: 'CONFIG_DESK',
      reason: 'studio team',
    });
    expect([200, 201]).toContain(tpl.status);
    const keys = tpl.body.data.permissionKeys as string[];
    expect(keys).toEqual(
      expect.arrayContaining(['approval.rule.manage', 'studio.entity.manage', 'studio.workflow.manage']),
    );
    expect(keys).not.toContain('approval.request.act');
    // Submissions are business data: the configurator never reads them (review 2026-12-16, M2).
    expect(keys).not.toContain('form.submission.view');
    expect(keys.some((k) => k.startsWith('entity.'))).toBe(false);
  });

  it('cross-tenant keys and ids: rules, users, roles, requests and records of another organization never resolve', async () => {
    await createRule(h, admin, 'asset_high', 5000);
    const t = await newAsset(h, field, 9000);
    const p = await transition(h, field, t.id, 'issue', t.version).expect(201);
    const requestId = p.body.data.record.pendingApprovalRequestId as string;
    await req(h, 'get', '/admin/studio/approval-rules/asset_high', bAdmin).expect(404);
    await req(h, 'get', `/approvals/requests/${requestId}`, bAdmin).expect(404);
    expect([403, 404]).toContain((await act(h, bAdmin, requestId, 'APPROVE', 1)).status);
    // B has no "asset" (its generated keys do not exist there): refused before any lookup, nothing of A leaks.
    const rec = await req(h, 'get', `/entities/asset/records/${t.id}`, bAdmin);
    expect([403, 404]).toContain(rec.status);
    expect(JSON.stringify(rec.body)).not.toContain(t.id);
    // B cannot route to A's people or A's roles, nor test with A's user as requester.
    const bRule = await req(h, 'post', '/admin/studio/approval-rules', bAdmin, {
      key: 'steal',
      labels: L('x'),
      entityKey: 'asset',
      definition: { steps: [{ route: { type: 'USERS', userIds: [A.managerId] } }] },
      reason: 'x',
    }).expect(400);
    expect(bRule.body.error.details.map((d: { code: string }) => d.code)).toContain('ENTITY_NOT_FOUND');
    const bTest = await req(h, 'post', '/admin/studio/approval-rules/test', bAdmin, {
      entityKey: 'asset',
      transition: 'issue',
      record: { amount: 9000 },
      requesterUserId: A.userId,
    });
    expect([400, 404]).toContain(bTest.status);
    // B delegating to A's manager → not eligible
    await grantToRole(h, B.tenantId, 'ORG_ADMIN', ['approval.delegation.manage']);
    bAdmin = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    const del = await req(h, 'post', '/approvals/delegations', bAdmin, {
      toUserId: A.managerId,
      startsOn: B.today,
      endsOn: B.today,
      reason: 'x',
    }).expect(400);
    expect(del.body.error.details[0]).toMatchObject({ path: 'toUserId', code: 'NOT_ELIGIBLE' });
    await act(h, manager, requestId, 'APPROVE', 1).expect(201);
  });

  it('JSONLogic DoS: depth and size limits at save time; oversized bodies refused; the tester is bounded', async () => {
    let deep: unknown = { var: 'amount' };
    for (let i = 0; i < 200; i++) deep = { '!': [deep] };
    const wide = { or: Array.from({ length: 2000 }, (_, i) => ({ '==': [{ var: 'amount' }, i] })) };
    const longStr = { '==': [{ var: 'name' }, 'x'.repeat(20_000)] };
    for (const [condition, code] of [
      [deep, 'LOGIC_TOO_DEEP'],
      [wide, 'LOGIC_TOO_LARGE'],
      [longStr, 'LOGIC_TOO_LARGE'],
      [{ eval: ['1'] }, 'UNSUPPORTED_OPERATOR'],
    ] as const) {
      const res = await req(h, 'post', '/admin/studio/approval-rules', admin, {
        key: `dos_${randomUUID().slice(0, 6)}`,
        labels: L('x'),
        entityKey: 'asset',
        definition: { condition, steps: [{ route: { type: 'LEVELS_UP', levels: 1 } }] },
        reason: 'x',
      }).expect(400);
      expect(res.body.error.details.map((d: { code: string }) => d.code)).toContain(code);
    }
    const t0 = Date.now();
    const huge = await req(h, 'post', '/admin/studio/approval-rules/test', admin, {
      entityKey: 'asset',
      transition: 'issue',
      record: { name: 'x'.repeat(2_000_000) },
      requesterUserId: A.userId,
    });
    expect(huge.status).toBe(413);
    const many = await req(h, 'post', '/admin/studio/approval-rules/test', admin, {
      entityKey: 'asset',
      transition: 'issue',
      record: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i])),
      requesterUserId: A.userId,
    });
    expect([201, 400]).toContain(many.status);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('an approver without the record in scope is never routed, cannot see or decide it', async () => {
    // A second manager on another branch (peer of MGR-1, under the admin).
    const other = await req(h, 'post', '/admin/users', admin, {
      employeeCode: `M-${randomUUID().slice(0, 6)}`,
      name: 'Other Manager',
      mobile: '9811122233',
      roleKeys: ['MANAGER'],
    }).expect(200);
    const otherId = other.body.data.id as string;
    await placeUnder(h, admin.headers, otherId, A.adminId, { reason: 'branch' });
    await createRule(h, admin, 'asset_named', 0, {
      priority: 50,
      triggerActions: ['issue'],
      steps: [{ route: { type: 'USERS', userIds: [otherId] } }],
    });
    const t = await newAsset(h, field, 1);
    const p = await transition(h, field, t.id, 'issue', t.version).expect(201);
    const id = p.body.data.record.pendingApprovalRequestId as string;
    const d = (await req(h, 'get', `/approvals/requests/${id}`, admin).expect(200)).body.data;
    expect(d.ruleKey).toBe('asset_named');
    expect(d.steps[0].approvers).toEqual([
      expect.objectContaining({
        userId: A.adminId,
        via: 'FALLBACK',
        reason: expect.objectContaining({ code: 'FALLBACK_ORG_ADMIN' }),
      }),
    ]);
    // The manager of the requester is not on this request: no detail, no decision.
    await req(h, 'get', `/approvals/requests/${id}`, manager).expect(404);
    expect([403, 404]).toContain((await act(h, manager, id, 'APPROVE', 1)).status);
    await act(h, admin, id, 'APPROVE', 1).expect(201);
    await req(h, 'post', '/admin/studio/approval-rules/asset_named/deactivate', admin, {
      version: (await req(h, 'get', '/admin/studio/approval-rules/asset_named', admin)).body.data.version,
      reason: 'done',
    }).expect(201);
  });

  it('self-approval: FORBIDDEN excludes the requester everywhere; ALLOWED lets a named approver decide own request', async () => {
    await createRule(h, admin, 'asset_self', 0, {
      priority: 60,
      triggerActions: ['issue'],
      steps: [{ route: { type: 'USERS', userIds: [A.managerId, A.adminId] }, mode: 'ANY' }],
    });
    // The manager requests: excluded from the approvers even though named.
    const mine = await newAsset(h, manager, 1);
    const p = await transition(h, manager, mine.id, 'issue', mine.version).expect(201);
    const id = p.body.data.record.pendingApprovalRequestId as string;
    const d = (await req(h, 'get', `/approvals/requests/${id}`, admin).expect(200)).body.data;
    expect(d.steps[0].approvers.map((a: { userId: string }) => a.userId)).toEqual([A.adminId]);
    const self = await act(h, manager, id, 'APPROVE', 1).expect(403);
    expect(self.body.error.details.reason).toBe('SELF_APPROVAL_FORBIDDEN');
    await act(h, admin, id, 'APPROVE', 1).expect(201);
    // ALLOWED: the admin's own request may be approved by the admin.
    const cur = (await req(h, 'get', '/admin/studio/approval-rules/asset_self', admin)).body.data;
    await req(h, 'patch', '/admin/studio/approval-rules/asset_self', admin, {
      definition: {
        ...cur.draft,
        selfApproval: 'ALLOWED',
        steps: [{ route: { type: 'USERS', userIds: [A.adminId] } }],
      },
      version: cur.version,
      reason: 'allow',
    }).expect(200);
    await req(h, 'post', '/admin/studio/approval-rules/asset_self/publish', admin, {
      version: cur.version + 1,
      reason: 'go',
    }).expect(201);
    const own = await newAsset(h, admin, 1);
    const p2 = await transition(h, admin, own.id, 'issue', own.version).expect(201);
    expect(p2.body.data.outcome).toBe('PENDING_APPROVAL');
    await act(h, admin, p2.body.data.record.pendingApprovalRequestId, 'APPROVE', 1).expect(201);
    const rec = (await req(h, 'get', `/entities/asset/records/${own.id}`, admin).expect(200)).body.data;
    expect(rec.stateKey).toBe('ISSUED');
  });
});
