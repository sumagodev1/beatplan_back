import { randomUUID } from 'node:crypto';
import { act, createRule, newAsset, req, setupAsset, transition } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

/**
 * BUILD_GUIDE Phase 6 exit criterion, through the public API only (no code change, no database writes): the Org
 * Admin defines a new entity "Asset" (fields incl. an amount), its form, a 3-state workflow and an amount-based
 * approval rule; gives the roles the generated entity permissions; a field user creates assets from the phone; the
 * expensive one waits for approval routed to the field user's manager through the reporting closure, the manager
 * approves it from the web inbox and the record reaches the target state; the cheap one moves without approval.
 */
describeDb('E2E: Phase 6 exit — Asset entity, form, workflow and amount-based approval', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('studio → roles → field user creates → pending → manager approves → target state; below threshold moves', async () => {
    const T = await seedTestTenant(h, 'E2EA');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);

    // 1. Studio: workflow (3 states), entity Asset with its form, rule "amount > 50 000 → one level up".
    await setupAsset(h, admin, { rule: false });
    await createRule(h, admin, 'asset_capex', 50_000);
    const entity = (await req(h, 'get', '/admin/studio/entities/asset', admin).expect(200)).body.data;
    expect(entity).toMatchObject({ status: 'ACTIVE', publishedVersion: 1 });
    const catalogue = JSON.stringify((await req(h, 'get', '/admin/permissions', admin).expect(200)).body.data);
    expect(catalogue).toContain('"entity.asset.view"');
    expect(catalogue).toContain('"entity.asset.create"');

    // 2. Roles get the generated permissions through the roles API.
    const roles = (await req(h, 'get', '/admin/roles', admin).expect(200)).body.data as {
      id: string;
      key: string;
    }[];
    for (const key of ['FIELD_EMPLOYEE', 'MANAGER']) {
      const id = roles.find((r) => r.key === key)!.id;
      const role = (await req(h, 'get', `/admin/roles/${id}`, admin).expect(200)).body.data;
      await req(h, 'patch', `/admin/roles/${id}`, admin, {
        permissionKeys: [...role.permissionKeys, 'entity.asset.view', 'entity.asset.create', 'entity.asset.update'],
        reason: 'assets',
        version: role.version,
      }).expect(200);
    }

    // 3. The field user (phone) sees the entity in the config and creates two assets.
    const field = await login(h, T.code);
    const manager = await webLogin(h, T.code, '9876543211');
    const cheap = await newAsset(h, field, 12_000);
    const dear = await newAsset(h, field, 240_000);
    expect(dear).toMatchObject({ stateKey: 'REQUESTED', pendingApprovalRequestId: null });

    // 4. Below the threshold: moves at once.
    const moved = await transition(h, field, cheap.id, 'issue', cheap.version).expect(201);
    expect(moved.body.data).toMatchObject({ outcome: 'APPLIED', record: { stateKey: 'ISSUED' } });

    // 5. Above: pending, routed to the manager one level up the reporting closure.
    const pending = await transition(h, field, dear.id, 'issue', dear.version, 'New laptop for the team').expect(201);
    expect(pending.body.data.outcome).toBe('PENDING_APPROVAL');
    const requestId = pending.body.data.record.pendingApprovalRequestId as string;
    expect(pending.body.data.record.stateKey).toBe('REQUESTED');

    const inbox = await req(h, 'get', '/approvals/inbox', manager).expect(200);
    expect(inbox.body.data).toEqual([
      expect.objectContaining({ id: requestId, ruleKey: 'asset_capex', toState: 'ISSUED', mine: expect.anything() }),
    ]);
    const detail = (await req(h, 'get', `/approvals/requests/${requestId}`, manager).expect(200)).body.data;
    expect(detail.record).toMatchObject({ formKey: 'asset', data: expect.objectContaining({ amount: 240_000 }) });
    expect(detail.steps[0].approvers).toEqual([
      expect.objectContaining({
        userId: T.managerId,
        reason: expect.objectContaining({
          code: 'LEVELS_UP',
          params: expect.objectContaining({ depth: 1, nodeId: T.nodeIds.ORG_REPORTING!.mgr }),
        }),
      }),
    ]);
    // the admin (two levels up) is not asked; the requester cannot approve their own request
    expect((await req(h, 'get', '/approvals/inbox', admin).expect(200)).body.data).toEqual([]);
    await act(h, field, requestId, 'APPROVE', detail.version).expect(403);

    // 6. Manager approves → target state, history complete.
    const ok = await act(h, manager, requestId, 'APPROVE', detail.version, { comment: 'Budgeted' }).expect(201);
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', replayed: false });
    const rec = (await req(h, 'get', `/entities/asset/records/${dear.id}`, field).expect(200)).body.data;
    expect(rec).toMatchObject({ stateKey: 'ISSUED', pendingApprovalRequestId: null });
    const wf = (await req(h, 'get', `/entities/asset/records/${dear.id}/workflow`, field).expect(200)).body.data;
    expect(wf.history.map((x: { outcome: string }) => x.outcome)).toEqual(['APPROVED', 'PENDING_APPROVAL']);
    expect((await req(h, 'get', '/approvals/inbox', manager).expect(200)).body.data).toEqual([]);
    const mine = (await req(h, 'get', '/approvals/inbox?box=requested', field).expect(200)).body.data;
    expect(mine).toEqual([expect.objectContaining({ id: requestId, status: 'APPROVED' })]);
    // a retried decision from a flaky network is idempotent only with the same operationId
    const again = await req(h, 'post', `/approvals/requests/${requestId}/actions`, manager, {
      action: 'APPROVE',
      version: detail.version,
      operationId: randomUUID(),
    }).expect(409);
    expect(again.body.error.details.reason).toBe('ALREADY_DECIDED');
  });

  it('capex: step 0.01 with 7-digit amounts, conditional + calculated fields, boundary, reject, replay, approved amount locked', async () => {
    const T = await seedTestTenant(h, 'E2EB');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const L = (en: string) => ({ en });
    await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'capex_flow',
      labels: L('Capex'),
      definition: {
        states: [
          { code: 'DRAFT', category: 'OPEN', labels: L('Draft'), initial: true },
          { code: 'ORDERED', category: 'IN_PROGRESS', labels: L('Ordered') },
          { code: 'CLOSED', category: 'DONE', labels: L('Closed'), terminal: true },
        ],
        transitions: [
          { from: 'DRAFT', to: 'ORDERED', action: 'order', labels: L('Order') },
          { from: 'ORDERED', to: 'CLOSED', action: 'close', labels: L('Close') },
        ],
      },
      reason: 'capex',
    }).expect(201);
    await req(h, 'post', '/admin/studio/workflows/capex_flow/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req(h, 'post', '/admin/studio/entities', admin, {
      key: 'capex',
      labels: L('Capex'),
      pluralLabels: L('Capex'),
      definition: {
        schema: {
          schemaVersion: 1,
          fields: [
            { key: 'name', type: 'text', labels: L('Name'), required: true },
            { key: 'qty', type: 'number', labels: L('Quantity'), required: true, min: 1, step: 1 },
            { key: 'unitPrice', type: 'currency', labels: L('Unit price'), required: true, min: 0, step: 0.01 },
            {
              key: 'amount',
              type: 'calculated',
              labels: L('Amount'),
              expression: { '*': [{ var: 'qty' }, { var: 'unitPrice' }] },
            },
            {
              key: 'justification',
              type: 'text',
              labels: L('Justification'),
              visibleIf: { '>': [{ var: 'amount' }, 100000] },
              requiredIf: { '>': [{ var: 'amount' }, 100000] },
            },
          ],
        },
        titleTemplate: '{name}',
        searchFields: ['name'],
        workflowKey: 'capex_flow',
        ownerMode: 'CREATOR',
      },
      reason: 'capex',
    }).expect(201);
    await req(h, 'post', '/admin/studio/entities/capex/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req(h, 'post', '/admin/studio/approval-rules', admin, {
      key: 'capex_big',
      labels: L('Big capex'),
      entityKey: 'capex',
      definition: {
        triggerActions: ['order'],
        condition: { '>': [{ var: 'amount' }, 1000000] },
        steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY' }],
      },
      reason: 'capex',
    }).expect(201);
    await req(h, 'post', '/admin/studio/approval-rules/capex_big/publish', admin, { version: 1, reason: 'go' }).expect(
      201,
    );
    const roles = (await req(h, 'get', '/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    for (const key of ['FIELD_EMPLOYEE', 'MANAGER']) {
      const id = roles.find((r) => r.key === key)!.id;
      const role = (await req(h, 'get', `/admin/roles/${id}`, admin).expect(200)).body.data;
      await req(h, 'patch', `/admin/roles/${id}`, admin, {
        permissionKeys: [...role.permissionKeys, 'entity.capex.view', 'entity.capex.create', 'entity.capex.update'],
        reason: 'capex',
        version: role.version,
      }).expect(200);
    }
    const field = await login(h, T.code);
    const manager = await webLogin(h, T.code, '9876543211');
    const create = (data: object) => req(h, 'post', '/entities/capex/records', field, { data });
    const go = (id: string, version: number, operationId = randomUUID()) =>
      req(h, 'post', `/entities/capex/records/${id}/transitions`, field, { transition: 'order', version, operationId });

    // step 0.01 holds for 7-digit amounts (no float drift); a third decimal is refused.
    const bad = await create({ name: 'x', qty: 1, unitPrice: 1234567.891, justification: 'y' }).expect(400);
    expect(bad.body.error.details).toEqual([
      expect.objectContaining({ path: 'unitPrice', code: 'TYPE', params: expect.objectContaining({ step: 0.01 }) }),
    ]);
    await create({ name: 'ok', qty: 1, unitPrice: 9999999.99, justification: 'y' }).expect(201);
    // conditional: above 100 000 the justification shows and is required; the client cannot set `amount`.
    const noWhy = await create({ name: 'Server', qty: 1, unitPrice: 1234567.89 }).expect(400);
    expect(noWhy.body.error.details).toEqual([expect.objectContaining({ path: 'justification', code: 'REQUIRED' })]);
    const forged = await create({ name: 'Cheap', qty: 1, unitPrice: 10, amount: 99 }).expect(201);
    expect(forged.body.data.data.amount).toBe(10);
    // a hidden conditional value is dropped
    const small = await create({ name: 'Mouse', qty: 2, unitPrice: 12.5, justification: 'n/a' }).expect(201);
    expect(small.body.data.data).toEqual({ name: 'Mouse', qty: 2, unitPrice: 12.5, amount: 25 });

    // boundary: exactly 1 000 000.00 moves at once; 1 000 000.01 waits for approval.
    const edge = (await create({ name: 'Edge', qty: 1, unitPrice: 1000000, justification: 'replacement' }).expect(201))
      .body.data;
    expect((await go(edge.id, edge.version).expect(201)).body.data.outcome).toBe('APPLIED');
    const over = (
      await create({ name: 'Over', qty: 1, unitPrice: 1000000.01, justification: 'replacement' }).expect(201)
    ).body.data;
    const op = randomUUID();
    const p1 = await go(over.id, over.version, op).expect(201);
    expect(p1.body.data.outcome).toBe('PENDING_APPROVAL');
    // replay: the same operationId answers the stored outcome, no second request
    const p2 = await go(over.id, over.version, op).expect(201);
    expect(p2.body.data).toMatchObject({ replayed: true, outcome: 'PENDING_APPROVAL' });
    const requestId = p1.body.data.record.pendingApprovalRequestId as string;
    expect(p2.body.data.record.pendingApprovalRequestId).toBe(requestId);
    // reject → stays in DRAFT, the requester can still edit
    await act(h, manager, requestId, 'REJECT', 1).expect(400);
    await act(h, manager, requestId, 'REJECT', 1, { comment: 'Over budget' }).expect(201);
    const rejected = (await req(h, 'get', `/entities/capex/records/${over.id}`, field).expect(200)).body.data;
    expect(rejected).toMatchObject({ stateKey: 'DRAFT', pendingApprovalRequestId: null });

    // M.2 #24: an approved amount cannot change without a new approval.
    const big = (await create({ name: 'Rack', qty: 3, unitPrice: 400000.5, justification: 'new site' }).expect(201))
      .body.data;
    expect(big.data.amount).toBe(1200001.5);
    const pb = await go(big.id, big.version).expect(201);
    const bigReq = pb.body.data.record.pendingApprovalRequestId as string;
    // while pending, nothing the approver sees can change
    await req(h, 'patch', `/entities/capex/records/${big.id}`, field, {
      data: { qty: 30 },
      version: pb.body.data.record.version,
    }).expect(409);
    await act(h, manager, bigReq, 'APPROVE', 1, { comment: 'ok' }).expect(201);
    const approved = (await req(h, 'get', `/entities/capex/records/${big.id}`, field).expect(200)).body.data;
    expect(approved).toMatchObject({ stateKey: 'ORDERED', data: expect.objectContaining({ amount: 1200001.5 }) });
    const raise = await req(h, 'patch', `/entities/capex/records/${big.id}`, field, {
      data: { qty: 30 },
      version: approved.version,
    }).expect(400);
    expect(raise.body.error.details).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'READ_ONLY' })]));
    // fields the rule never looked at stay editable
    await req(h, 'patch', `/entities/capex/records/${big.id}`, field, {
      data: { name: 'Rack (site B)' },
      version: approved.version,
    }).expect(200);
    // after the terminal state nothing changes (edit policy: DONE locked)
    const closed = await req(h, 'post', `/entities/capex/records/${big.id}/transitions`, field, {
      transition: 'close',
      version: approved.version + 1,
      operationId: randomUUID(),
    }).expect(201);
    const locked = await req(h, 'patch', `/entities/capex/records/${big.id}`, field, {
      data: { name: 'late' },
      version: closed.body.data.record.version,
    }).expect(409);
    expect(locked.body.error.details.reason).toBe('RECORD_LOCKED');
  });
});
