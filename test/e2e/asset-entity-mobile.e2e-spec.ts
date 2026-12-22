import { randomUUID } from 'node:crypto';
import { act, req } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  syncOp,
  webLogin,
} from '../support/harness.js';

/**
 * PHASE10_CONTRACT §3.4 — the Phase 6 exit test on the phone ("Asset" entity on mobile), API only, no code: the Org
 * Admin builds the entity in the Studio (every phone field type: text, number, currency purchaseValue, date, master
 * dropdown, photo, signature, geo, qr serial, repeat parts, calculated total), a DRAFT → SUBMITTED → APPROVED
 * workflow and the rule "purchaseValue > 50 000 → one level up". The phone pushes `entity_record` CREATE + ACTION
 * submit through the offline outbox; the request lands in the manager's inbox; the manager approves; the record is
 * APPROVED and the phone pulls it back (dataset entity_records).
 */
const L = (en: string, hi = en, mr = en) => ({ en, hi, mr });

export const ASSET_MOBILE_WORKFLOW = {
  states: [
    { code: 'DRAFT', category: 'OPEN', labels: L('Draft', 'ड्राफ़्ट', 'मसुदा'), initial: true },
    { code: 'SUBMITTED', category: 'IN_PROGRESS', labels: L('Submitted', 'जमा किया', 'सादर केले') },
    { code: 'APPROVED', category: 'DONE', labels: L('Approved', 'स्वीकृत', 'मंजूर'), terminal: true },
  ],
  transitions: [
    { from: 'DRAFT', to: 'SUBMITTED', action: 'submit', labels: L('Submit', 'जमा करें', 'सादर करा') },
    { from: 'SUBMITTED', to: 'APPROVED', action: 'approve', labels: L('Approve', 'स्वीकृत करें', 'मंजूर करा') },
  ],
};

export const ASSET_MOBILE_SCHEMA = {
  schemaVersion: 1,
  fields: [
    { key: 'name', type: 'text', labels: L('Name', 'नाम', 'नाव'), required: true, maxLength: 120 },
    { key: 'quantity', type: 'number', labels: L('Quantity', 'मात्रा', 'प्रमाण'), required: true, min: 1 },
    {
      key: 'purchaseValue',
      type: 'currency',
      labels: L('Purchase value', 'ख़रीद मूल्य', 'खरेदी किंमत'),
      required: true,
      min: 0,
      step: 0.01,
    },
    { key: 'purchasedOn', type: 'date', labels: L('Purchased on', 'ख़रीद तिथि', 'खरेदी दिनांक') },
    { key: 'category', type: 'dropdown', labels: L('Category', 'श्रेणी', 'वर्ग'), options: 'master:customer_category' },
    { key: 'photo', type: 'photo', labels: L('Photo', 'फ़ोटो', 'फोटो'), maxFiles: 2 },
    { key: 'signature', type: 'signature', labels: L('Signature', 'हस्ताक्षर', 'स्वाक्षरी') },
    { key: 'location', type: 'geo', labels: L('Location', 'स्थान', 'ठिकाण') },
    { key: 'serial', type: 'qr', labels: L('Serial', 'सीरियल', 'सिरियल'), required: true },
    {
      key: 'parts',
      type: 'repeat',
      labels: L('Parts', 'पुर्ज़े', 'भाग'),
      maxRows: 10,
      fields: [
        { key: 'sku', type: 'text', labels: L('SKU'), required: true },
        { key: 'cost', type: 'currency', labels: L('Cost', 'लागत', 'खर्च'), min: 0 },
      ],
    },
    {
      key: 'total',
      type: 'calculated',
      labels: L('Total', 'कुल', 'एकूण'),
      expression: { '*': [{ var: 'quantity' }, { var: 'purchaseValue' }] },
      step: 0.01,
    },
  ],
};

describeDb('E2E: Phase 10 — Asset entity on mobile (Phase 6 exit test on the phone)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('studio → phone pushes CREATE + submit → manager inbox → approve → APPROVED pulled by the phone', async () => {
    const T = await seedTestTenant(h, 'E2EM');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);

    // 1. Studio (API only): workflow, entity with every phone field type (mobileOffline), approval rule.
    await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'asset_mobile',
      labels: L('Asset (mobile)'),
      definition: ASSET_MOBILE_WORKFLOW,
      reason: 'assets on the phone',
    }).expect(201);
    await req(h, 'post', '/admin/studio/workflows/asset_mobile/publish', admin, { version: 1, reason: 'go' }).expect(
      201,
    );
    await req(h, 'post', '/admin/studio/entities', admin, {
      key: 'asset',
      labels: L('Asset', 'संपत्ति', 'मालमत्ता'),
      pluralLabels: L('Assets', 'संपत्तियाँ', 'मालमत्ता'),
      definition: {
        schema: ASSET_MOBILE_SCHEMA,
        titleTemplate: '{serial} – {name}',
        searchFields: ['name', 'serial'],
        listColumns: ['name', 'serial', 'purchaseValue'],
        workflowKey: 'asset_mobile',
        ownerMode: 'CREATOR',
        mobileOffline: true,
      },
      reason: 'assets',
    }).expect(201);
    await req(h, 'post', '/admin/studio/entities/asset/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req(h, 'post', '/admin/studio/approval-rules', admin, {
      key: 'asset_capex',
      labels: L('Asset above 50 000'),
      entityKey: 'asset',
      definition: {
        triggerActions: ['submit'],
        condition: { '>': [{ var: 'purchaseValue' }, 50000] },
        steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY' }],
      },
      reason: 'capex',
    }).expect(201);
    await req(h, 'post', '/admin/studio/approval-rules/asset_capex/publish', admin, {
      version: 1,
      reason: 'go',
    }).expect(201);
    const roles = (await req(h, 'get', '/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    for (const key of ['FIELD_EMPLOYEE', 'MANAGER']) {
      const id = roles.find((r) => r.key === key)!.id;
      const role = (await req(h, 'get', `/admin/roles/${id}`, admin).expect(200)).body.data;
      await req(h, 'patch', `/admin/roles/${id}`, admin, {
        permissionKeys: [...role.permissionKeys, 'entity.asset.view', 'entity.asset.create', 'entity.asset.update'],
        reason: 'assets',
        version: role.version,
      }).expect(200);
    }

    // 2. The phone: published definition with en / hi / mr labels, Records in the menu.
    const field = await login(h, T.code);
    const ent = (await req(h, 'get', '/entities/asset', field).expect(200)).body.data;
    expect(ent.definition.mobileOffline).toBe(true);
    expect(ent.definition.schema.fields.map((f: { type: string }) => f.type)).toEqual([
      'text',
      'number',
      'currency',
      'date',
      'dropdown',
      'photo',
      'signature',
      'geo',
      'qr',
      'repeat',
      'calculated',
    ]);
    expect(ent.labels).toMatchObject({ hi: 'संपत्ति', mr: 'मालमत्ता' });
    const boot = (await req(h, 'get', '/mobile/bootstrap', field).expect(200)).body.data;
    expect([...boot.navigation.tabs, ...boot.navigation.drawer].map((n: { key: string }) => n.key)).toContain(
      'records',
    );

    // 3. Offline: CREATE + ACTION submit queued, then one push (the outbox order).
    const category = await h.owner.masterValue.findFirst({
      where: { tenantId: T.tenantId, active: true, list: { key: 'customer_category' } },
      select: { code: true },
    });
    const create = syncOp({
      entity: 'entity_record',
      op: 'CREATE',
      payload: {
        entityKey: 'asset',
        data: {
          name: 'Delivery van',
          quantity: 2,
          purchaseValue: 61250.5,
          purchasedOn: '2026-12-01',
          ...(category ? { category: category.code } : {}),
          photo: [`offline/${randomUUID()}`],
          signature: `offline/${randomUUID()}`,
          location: { lat: 19.9975, lng: 73.7898, accuracy: 11, capturedAt: new Date().toISOString() },
          serial: 'SN-0007',
          parts: [{ sku: 'TYRE', cost: 4000 }, { sku: 'JACK' }],
          total: 1, // calculated: the server computes it
        },
      },
    });
    const submit = syncOp({
      entity: 'entity_record',
      op: 'ACTION',
      action: 'transition',
      entityId: create.entityId,
      baseVersion: 1,
      payload: { transitionKey: 'submit', comment: 'Van for the north route' },
    });
    const res = (await req(h, 'post', '/mobile/sync/push', field, { operations: [create, submit] }).expect(200)).body
      .data.results as { status: string; serverRecord?: Record<string, unknown> }[];
    expect(res.map((r) => r.status)).toEqual(['ACCEPTED', 'ACCEPTED']);
    expect(res[0]!.serverRecord).toMatchObject({ id: create.entityId, stateKey: 'DRAFT', data: { total: 122501 } });
    // waiting for approval: state unchanged, the request id on the record
    expect(res[1]!.serverRecord).toMatchObject({ stateKey: 'DRAFT' });
    const requestId = res[1]!.serverRecord!.pendingApprovalRequestId as string;
    expect(requestId).toEqual(expect.any(String));

    // 4. Manager inbox → approve.
    const manager = await webLogin(h, T.code, '9876543211');
    const inbox = (await req(h, 'get', '/approvals/inbox', manager).expect(200)).body.data as {
      id: string;
      ruleKey: string;
      toState: string;
    }[];
    expect(inbox).toEqual([expect.objectContaining({ id: requestId, ruleKey: 'asset_capex', toState: 'SUBMITTED' })]);
    const detail = (await req(h, 'get', `/approvals/requests/${requestId}`, manager).expect(200)).body.data;
    await act(h, manager, requestId, 'APPROVE', detail.version, { comment: 'Budgeted' }).expect(201);
    const submitted = (await req(h, 'get', `/entities/asset/records/${create.entityId}`, field).expect(200)).body.data;
    expect(submitted).toMatchObject({ stateKey: 'SUBMITTED', pendingApprovalRequestId: null });

    // 5. The manager moves it to APPROVED (web); the phone pulls the final state.
    await req(h, 'post', `/entities/asset/records/${create.entityId}/transitions`, manager, {
      transition: 'approve',
      version: submitted.version,
      operationId: randomUUID(),
    }).expect(201);
    const pull = (await req(h, 'get', '/mobile/sync/pull?dataset=entity_records', field).expect(200)).body.data as {
      changes: { id: string; deleted: boolean; record?: Record<string, unknown> }[];
    };
    expect(pull.changes.find((c) => c.id === create.entityId)).toMatchObject({
      deleted: false,
      record: { stateKey: 'APPROVED', data: expect.objectContaining({ serial: 'SN-0007', total: 122501 }) },
    });
    // replaying the whole outbox after an app kill changes nothing
    const replay = (await req(h, 'post', '/mobile/sync/push', field, { operations: [create, submit] }).expect(200)).body
      .data.results as { status: string }[];
    expect(replay.map((r) => r.status)).toEqual(['DUPLICATE_ALREADY_PROCESSED', 'DUPLICATE_ALREADY_PROCESSED']);
    expect(await h.owner.entityRecord.count({ where: { tenantId: T.tenantId, entityKey: 'asset' } })).toBe(1);
  });
});
