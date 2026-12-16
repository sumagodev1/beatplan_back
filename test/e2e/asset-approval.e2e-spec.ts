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
});
