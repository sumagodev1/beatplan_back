import { randomUUID } from 'node:crypto';
import { ApprovalsService } from '../../src/approvals/approvals.service.js';
import { SchemaPatternAudit } from '../../src/forms-runtime/schema-pattern-audit.js';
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
import { grantToRole } from '../support/rbac.js';

const L = (en: string) => ({ en });
const KEYS = ['view', 'create', 'update'].map((a) => `entity.asset.${a}`);

/**
 * Phase 6 review fixes (2026-12-16): approval routing edge cases (empty steps, fallback roles as data, module off),
 * studio guards (max_workflows, visit, webhook, LIST_IN_USE, NOW_UNIQUE), custom-field data retention, forms scope,
 * the startup pattern re-check and RE2 at runtime.
 */
describeDb('Phase 6 — review fixes (2026-12-16)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let manager: WebSession;
  let field: Session;
  const maintain = (now = new Date()) => h.app.get(ApprovalsService).maintainTenant(A.tenantId, now);
  const put = (path: string, s: { headers: Record<string, string> }, body: object) =>
    h.http().put(`/api/v1${path}`).set(s.headers).send(body);
  const bump = () => h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'RVF');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, admin, { rule: false });
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', KEYS);
    await grantToRole(h, A.tenantId, 'MANAGER', KEYS);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', [...KEYS, 'entity.asset.export']);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  it('a step nobody can decide is refused at submit (409 NO_APPROVER with stepIndex), never a stuck request', async () => {
    await createRule(h, admin, 'two_steps_bad', 0, {
      steps: [
        { route: { type: 'LEVELS_UP', levels: 1 } },
        // the field user has no approval.request.act: never an approver
        { route: { type: 'USERS', userIds: [A.userId] } },
      ],
    });
    // the settings name only roles nobody active holds → no fallback either
    const nobody = await h.owner.role.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        key: `NOBODY_${randomUUID().slice(0, 4)}`,
        name: 'Nobody',
        permissionKeys: [],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    const s0 = (await req(h, 'get', '/approvals/settings', admin).expect(200)).body.data;
    expect(s0.fallbackRoleKeys).toEqual(['ORG_ADMIN']);
    const unknown = await h
      .http()
      .put('/api/v1/approvals/settings')
      .set(admin.headers)
      .send({ fallbackRoleKeys: ['NO_SUCH_ROLE'], version: s0.version, reason: 'x' })
      .expect(400);
    expect(unknown.body.error.details[0]).toMatchObject({ code: 'ROLE_NOT_FOUND' });
    const s1 = await h
      .http()
      .put('/api/v1/approvals/settings')
      .set(admin.headers)
      .send({ fallbackRoleKeys: [nobody.key], version: s0.version, reason: 'test' })
      .expect(200);
    await h
      .http()
      .put('/api/v1/approvals/settings')
      .set(admin.headers)
      .send({ fallbackRoleKeys: ['ORG_ADMIN'], version: s0.version, reason: 'stale' })
      .expect(409);
    // the field user's settings write is refused (approval.rule.manage)
    await h.http().put('/api/v1/approvals/settings').set(field.headers).send({}).expect(403);

    const r = await newAsset(h, field, 10);
    const t = await transition(h, field, r.id, 'issue', r.version).expect(409);
    expect(t.body.error.details).toMatchObject({ reason: 'NO_APPROVER', ruleKey: 'two_steps_bad', stepIndex: 1 });
    const still = (await req(h, 'get', `/entities/asset/records/${r.id}`, field).expect(200)).body.data;
    expect(still).toMatchObject({ stateKey: 'REQUESTED', pendingApprovalRequestId: null });

    // second step resolvable at submit, emptied before it starts → the request is cancelled (approval.stuck)
    const rule = (await req(h, 'get', '/admin/studio/approval-rules/two_steps_bad', admin).expect(200)).body.data;
    await req(h, 'patch', '/admin/studio/approval-rules/two_steps_bad', admin, {
      version: rule.version,
      definition: {
        triggerActions: ['issue'],
        condition: { '>': [{ var: 'amount' }, 0] },
        steps: [{ route: { type: 'LEVELS_UP', levels: 1 } }, { route: { type: 'USERS', userIds: [A.adminId] } }],
      },
      reason: 'fix',
    }).expect(200);
    const rv = (await req(h, 'get', '/admin/studio/approval-rules/two_steps_bad', admin).expect(200)).body.data;
    await req(h, 'post', '/admin/studio/approval-rules/two_steps_bad/publish', admin, {
      version: rv.version,
      reason: 'go',
    }).expect(201);
    const r2 = await newAsset(h, field, 10);
    const p = await transition(h, field, r2.id, 'issue', r2.version).expect(201);
    expect(p.body.data.outcome).toBe('PENDING_APPROVAL');
    const id = p.body.data.record.pendingApprovalRequestId as string;
    // the step-2 approver loses the approver permission before step 2 starts
    const adminRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'ORG_ADMIN' } });
    const keys = adminRole.permissionKeys;
    await h.owner.role.update({
      where: { id: adminRole.id },
      data: { permissionKeys: keys.filter((k) => k !== 'approval.request.act') },
    });
    await bump();
    await act(h, manager, id, 'APPROVE', 1).expect(201);
    const after = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id } });
    expect(after.status).toBe('CANCELLED');
    const cancel = await h.owner.approvalAction.findFirst({ where: { requestId: id, action: 'CANCEL' } });
    expect(cancel?.details).toMatchObject({ reason: 'NO_APPROVER' });
    const stuck = await h.owner.outboxEvent.count({ where: { aggregateId: id, eventType: 'approval.stuck' } });
    expect(stuck).toBe(1);
    const rec = (await req(h, 'get', `/entities/asset/records/${r2.id}`, field).expect(200)).body.data;
    expect(rec).toMatchObject({ stateKey: 'REQUESTED', pendingApprovalRequestId: null });
    // restore
    await h.owner.role.update({ where: { id: adminRole.id }, data: { permissionKeys: keys } });
    await bump();
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await h
      .http()
      .put('/api/v1/approvals/settings')
      .set(admin.headers)
      .send({ fallbackRoleKeys: ['ORG_ADMIN'], version: s1.body.data.version, reason: 'back' })
      .expect(200);
    const rr = (await req(h, 'get', '/admin/studio/approval-rules/two_steps_bad', admin).expect(200)).body.data;
    await req(h, 'post', '/admin/studio/approval-rules/two_steps_bad/deactivate', admin, {
      version: rr.version,
      reason: 'done',
    });
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'two_steps_bad' },
      data: { status: 'INACTIVE' },
    });
  });

  it('approval rules are inert while the approvals module is off; pending requests are cancelled (MODULE_DISABLED)', async () => {
    await createRule(h, admin, 'asset_mod', 5000);
    const r = await newAsset(h, field, 9000);
    const p = await transition(h, field, r.id, 'issue', r.version).expect(201);
    const id = p.body.data.record.pendingApprovalRequestId as string;
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'approvals', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const totals = await maintain();
    expect(totals.cancelled).toBeGreaterThanOrEqual(1);
    const cancelled = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id } });
    expect(cancelled.status).toBe('CANCELLED');
    const why = await h.owner.approvalAction.findFirst({ where: { requestId: id, action: 'CANCEL' } });
    expect(why?.details).toMatchObject({ reason: 'MODULE_DISABLED' });
    // a new expensive transition applies at once: no rule runs while the module is off
    const r2 = await newAsset(h, field, 9000);
    const ok = await transition(h, field, r2.id, 'issue', r2.version).expect(201);
    expect(ok.body.data.outcome).toBe('APPLIED');
    await h.owner.tenantEntitlementOverride.deleteMany({ where: { tenantId: A.tenantId, featureKey: 'approvals' } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'asset_mod' },
      data: { status: 'INACTIVE' },
    });
  });

  it('workflow studio: webhook refused until Phase 12; engine-only fields refused on `visit`; max_workflows', async () => {
    const states = [
      { code: 'A', category: 'OPEN', labels: L('A'), initial: true },
      { code: 'B', category: 'DONE', labels: L('B'), terminal: true },
    ];
    const hook = await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'hooked',
      labels: L('Hooked'),
      definition: {
        states,
        transitions: [
          {
            from: 'A',
            to: 'B',
            action: 'go',
            sideEffects: [{ type: 'webhook', config: { endpointId: randomUUID() } }],
          },
        ],
      },
      reason: 'x',
    }).expect(400);
    expect(hook.body.error.details[0]).toMatchObject({
      path: 'definition.transitions.0.sideEffects.0',
      code: 'WEBHOOK_NOT_AVAILABLE',
    });
    const loose = await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'loose',
      labels: L('Loose'),
      definition: {
        states,
        transitions: [{ from: 'A', to: 'B', action: 'go', sideEffects: [{ type: 'notify', config: { to: 'x@y' } }] }],
      },
      reason: 'x',
    }).expect(400);
    expect(loose.body.error.code).toBe('VALIDATION_FAILED');
    const visit = await req(h, 'get', '/admin/studio/workflows/visit', admin);
    if (visit.status === 200) {
      const def = visit.body.data.draft ?? visit.body.data.published;
      const bad = await req(h, 'patch', '/admin/studio/workflows/visit', admin, {
        version: visit.body.data.version,
        definition: {
          ...def,
          transitions: def.transitions.map((t: object, i: number) =>
            // Phase 7: permissions / guards run on the visit workflow now; approval routing waits for Phase 9
            i === 0 ? { ...t, approvalRule: 'any_rule' } : t,
          ),
        },
        reason: 'x',
      }).expect(400);
      expect(bad.body.error.details[0]).toMatchObject({ code: 'NOT_SUPPORTED_FOR_VISIT' });
    } else {
      const bad = await req(h, 'post', '/admin/studio/workflows', admin, {
        key: 'visit',
        labels: L('Visit'),
        definition: { states, transitions: [{ from: 'A', to: 'B', action: 'go', rejectTo: 'A' }] },
        reason: 'x',
      }).expect(400);
      expect(bad.body.error.details[0]).toMatchObject({ code: 'NOT_SUPPORTED_FOR_VISIT' });
    }
    // max_workflows: the limit counts distinct keys (published or draft)
    const [cnt] = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM (SELECT key FROM workflow_definitions WHERE tenant_id = ${A.tenantId}::uuid
        UNION SELECT key FROM workflow_drafts WHERE tenant_id = ${A.tenantId}::uuid) k`;
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'max_workflows', limitValue: Number(cnt?.n ?? 0) },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const over = await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'one_more',
      labels: L('One more'),
      definition: { states, transitions: [{ from: 'A', to: 'B', action: 'go' }] },
      reason: 'x',
    }).expect(409);
    expect(over.body.error).toMatchObject({ code: 'QUOTA_EXCEEDED', details: { key: 'max_workflows' } });
    await h.owner.tenantEntitlementOverride.deleteMany({
      where: { tenantId: A.tenantId, featureKey: 'max_workflows' },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
  });

  it('masters: a list used by a schema cannot be deleted (LIST_IN_USE)', async () => {
    await req(h, 'post', '/admin/masters', admin, { key: 'asset_kind', labels: L('Kind'), reason: 'r' }).expect(201);
    await req(h, 'post', '/admin/studio/forms', admin, {
      key: 'kind_form',
      labels: L('Kind form'),
      schema: { schemaVersion: 1, fields: [{ key: 'k', type: 'dropdown', options: 'master:asset_kind' }] },
      reason: 'r',
    }).expect(201);
    const l = (await req(h, 'get', '/admin/masters/asset_kind', admin).expect(200)).body.data;
    const del = await req(h, 'delete', '/admin/masters/asset_kind', admin, { version: l.version, reason: 'r' }).expect(
      409,
    );
    expect(del.body.error.details).toMatchObject({
      reason: 'LIST_IN_USE',
      usedBy: [{ kind: 'form', key: 'kind_form' }],
    });
  });

  it('studio publish: newly unique fields need unique existing values (UNIQUE_DUPLICATES), keys backfilled', async () => {
    await newAsset(h, field, 1);
    await newAsset(h, field, 1); // same amount twice
    const e = (await req(h, 'get', '/admin/studio/entities/asset', admin).expect(200)).body.data;
    const def = e.draft ?? e.published;
    const fields = def.schema.fields.map((f: { key: string }) => (f.key === 'amount' ? { ...f, unique: true } : f));
    const saved = await req(h, 'patch', '/admin/studio/entities/asset', admin, {
      version: e.version,
      definition: { ...def, schema: { ...def.schema, fields } },
      reason: 'unique amounts',
    }).expect(200);
    const dry = await req(h, 'post', '/admin/studio/entities/asset/publish', admin, {
      version: saved.body.data.version,
      reason: 'go',
      dryRun: true,
    }).expect(201);
    expect(dry.body.data.breaking).toEqual(expect.arrayContaining([{ key: 'amount', reason: 'NOW_UNIQUE' }]));
    expect(dry.body.data.impact.duplicates).toEqual([expect.objectContaining({ field: 'amount' })]);
    expect(dry.body.data.impact.byVersion).toEqual(expect.arrayContaining([expect.objectContaining({ version: 1 })]));
    const refused = await req(h, 'post', '/admin/studio/entities/asset/publish', admin, {
      version: saved.body.data.version,
      reason: 'go',
      acceptBreaking: true,
    }).expect(409);
    expect(refused.body.error.details.reason).toBe('UNIQUE_DUPLICATES');
    // put the draft back
    await req(h, 'patch', '/admin/studio/entities/asset', admin, {
      version: saved.body.data.version,
      definition: def,
      reason: 'back',
    }).expect(200);
  });

  it('custom fields keep values of removed fields; an old app creating without customData is accepted', async () => {
    await put('/admin/custom-fields/user', admin, {
      schema: {
        schemaVersion: 1,
        fields: [
          { key: 'shirt', type: 'text' },
          { key: 'shoe', type: 'number' },
        ],
      },
      version: 0,
      reason: 'kit',
    }).expect(200);
    let u = (await req(h, 'get', `/admin/users/${A.userId}`, admin).expect(200)).body.data;
    u = (
      await req(h, 'patch', `/admin/users/${A.userId}`, admin, {
        customData: { shirt: 'M', shoe: 42 },
        version: u.version,
        reason: 'r',
      }).expect(200)
    ).body.data;
    await put('/admin/custom-fields/user', admin, {
      schema: { schemaVersion: 1, fields: [{ key: 'shirt', type: 'text' }] },
      version: 1,
      reason: 'no shoes',
    }).expect(200);
    const kept = await req(h, 'patch', `/admin/users/${A.userId}`, admin, {
      customData: { shirt: 'L' },
      version: u.version,
      reason: 'r',
    }).expect(200);
    expect(kept.body.data.customData).toEqual({ shirt: 'L', shoe: 42 });

    await put('/admin/custom-fields/customer', admin, {
      schema: { schemaVersion: 1, fields: [{ key: 'tier', type: 'text', required: true }] },
      version: 0,
      reason: 'tier',
    }).expect(200);
    const push = (payload: object) =>
      h
        .http()
        .post('/api/v1/mobile/sync/push')
        .set(field.headers)
        .send({
          operations: [
            {
              operationId: randomUUID(),
              entity: 'customer',
              entityId: randomUUID(),
              op: 'CREATE',
              payload,
              clientTime: new Date().toISOString(),
              baseVersion: null,
            },
          ],
        });
    const old = await push({ name: 'Old app shop' }).expect(200);
    expect(old.body.data.results[0].status).toBe('ACCEPTED');
    const fresh = await push({ name: 'New app shop', customData: {} }).expect(200);
    expect(fresh.body.data.results[0].status).toBe('REJECTED');
  });

  it('forms: a customer outside the submitter scope answers like a missing one', async () => {
    const other = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        code: `OTH-${randomUUID().slice(0, 6)}`,
        name: 'Not mine',
        assignedUserId: A.adminId,
      },
    });
    await req(h, 'post', '/admin/studio/forms', admin, {
      key: 'visit_note',
      labels: L('Visit note'),
      schema: { schemaVersion: 1, fields: [{ key: 'note', type: 'text' }] },
      reason: 'r',
    }).expect(201);
    await req(h, 'post', '/admin/studio/forms/visit_note/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', ['form.submission.create']);
    field = await login(h, A.code);
    const send = (customerId: string) =>
      req(h, 'post', '/forms/visit_note/submissions', field, {
        operationId: randomUUID(),
        values: { note: 'x' },
        customerId,
      });
    const foreign = await send(other.id).expect(400);
    const missing = await send(randomUUID()).expect(400);
    expect(foreign.body.error.details).toEqual(missing.body.error.details);
    await send(A.customerIds[0]!).expect(201);
  });

  it('stored schemas with unsafe patterns are reported at startup; RE2 keeps runtime validation linear', async () => {
    const ev = await h.owner.dynamicEntityVersion.findFirstOrThrow({
      where: { tenantId: A.tenantId, entityKey: 'asset' },
      orderBy: { version: 'desc' },
    });
    const def = ev.definition as { schema: { fields: { key: string; regex?: string }[] } };
    const patched = {
      ...def,
      schema: {
        ...def.schema,
        fields: def.schema.fields.map((f) => (f.key === 'name' ? { ...f, regex: '(a+)+' } : f)),
      },
    };
    await h.owner.dynamicEntityVersion.update({ where: { id: ev.id }, data: { definition: patched } });
    const findings = await h.app.get(SchemaPatternAudit).run(A.tenantId);
    expect(findings).toEqual([
      expect.objectContaining({ kind: 'entity', key: 'asset', path: 'fields.1.regex', code: 'UNSAFE_PATTERN' }),
    ]);
    const t0 = Date.now();
    const r = await req(h, 'post', '/entities/asset/records', field, {
      data: { assetTag: `RE-${randomUUID().slice(0, 6)}`, name: `${'a'.repeat(40)}!`, amount: 1 },
    }).expect(400);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.body.error.details[0]).toMatchObject({ path: 'name', code: 'PATTERN' });
    await h.owner.dynamicEntityVersion.update({ where: { id: ev.id }, data: { definition: def } });
  });
});
