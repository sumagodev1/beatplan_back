import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { ApprovalsMaintenanceJob } from '../../src/approvals/approvals-job.js';
import { ApprovalsService } from '../../src/approvals/approvals.service.js';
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
/** Loosely typed response body (fields asserted by the tests). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Detail = Record<string, any>;
const ENTITY_KEYS = ['view', 'create', 'update'].map((a) => `entity.asset.${a}`);

describeDb('Phase 6 — approval & rule engine (§5, §11.6)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let manager: WebSession;
  let field: Session;
  const maintain = (now: Date) => h.app.get(ApprovalsService).maintainTenant(A.tenantId, now);
  const detail = async (s: { headers: Record<string, string> }, id: string) => {
    const r = await req(h, 'get', `/approvals/requests/${id}`, s).expect(200);
    const data: Detail = r.body.data;
    return data;
  };
  /** Field user creates an asset and runs "issue": returns the record + the approval request id. */
  const pendingAsset = async (amount = 9000) => {
    const r = await newAsset(h, field, amount);
    const t = await transition(h, field, r.id, 'issue', r.version).expect(201);
    expect(t.body.data.outcome).toBe('PENDING_APPROVAL');
    return { record: t.body.data.record, requestId: t.body.data.record.pendingApprovalRequestId as string };
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'APR');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, admin, { rule: false });
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', ENTITY_KEYS);
    await grantToRole(h, A.tenantId, 'MANAGER', [...ENTITY_KEYS, 'approval.delegation.manage']);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', [...ENTITY_KEYS, 'entity.asset.delete']);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  it('studio: save-time checks with paths, JSONLogic limits, create / publish / versions, only for rule managers', async () => {
    let deep: unknown = { var: 'amount' };
    for (let i = 0; i < 25; i++) deep = { '!': [deep] };
    const bad = await req(h, 'post', '/admin/studio/approval-rules', admin, {
      key: 'broken',
      labels: L('Broken'),
      entityKey: 'asset',
      definition: {
        triggerActions: ['issue'],
        condition: { and: [{ eval: ['x'] }, deep] },
        treeKey: 'NO_TREE',
        steps: [
          { route: { type: 'ROLE_AT_ANCESTOR', roleKey: 'NO_ROLE' } },
          { route: { type: 'USERS', userIds: [randomUUID()] }, reminderHours: [3, 1] },
        ],
      },
      reason: 'r',
    }).expect(400);
    const codes = (bad.body.error.details as { path: string; code: string }[]).map((d) => `${d.path}:${d.code}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        'definition.treeKey:TREE_NOT_FOUND',
        'definition.steps.0.route.roleKey:ROLE_NOT_FOUND',
        'definition.steps.1.route.userIds:USER_NOT_FOUND',
        'definition.steps.1.reminderHours:NOT_ASCENDING',
      ]),
    );
    expect(codes.some((c) => c.endsWith(':UNSUPPORTED_OPERATOR'))).toBe(true);
    expect(codes.some((c) => c.endsWith(':LOGIC_TOO_DEEP'))).toBe(true);
    const unknownEntity = await req(h, 'post', '/admin/studio/approval-rules', admin, {
      key: 'ghost',
      labels: L('Ghost'),
      entityKey: 'ghost',
      definition: { steps: [{ route: { type: 'LEVELS_UP', levels: 1 } }] },
      reason: 'r',
    }).expect(400);
    expect(unknownEntity.body.error.details[0]).toMatchObject({ path: 'entityKey', code: 'ENTITY_NOT_FOUND' });

    await createRule(h, admin, 'asset_high', 5000);
    const dup = await req(h, 'post', '/admin/studio/approval-rules', admin, {
      key: 'asset_high',
      labels: L('Dup'),
      entityKey: 'asset',
      definition: { steps: [{ route: { type: 'LEVELS_UP', levels: 1 } }] },
      reason: 'r',
    }).expect(409);
    expect(dup.body.error.code).toBe('DUPLICATE');
    const d = (await req(h, 'get', '/admin/studio/approval-rules/asset_high', admin).expect(200)).body.data;
    expect(d).toMatchObject({
      status: 'ACTIVE',
      publishedVersion: 1,
      hasDraftChanges: false,
      triggerActions: ['issue'],
    });
    expect(d.published.steps[0]).toMatchObject({ mode: 'ANY', escalation: 'NEXT_LEVEL', slaHours: 2 });
    const stale = await req(h, 'patch', '/admin/studio/approval-rules/asset_high', admin, {
      labels: L('x'),
      version: 1,
      reason: 'r',
    }).expect(409);
    expect(stale.body.error.details).toMatchObject({ reason: 'VERSION_CONFLICT', currentVersion: d.version });
    const list = (await req(h, 'get', '/admin/studio/approval-rules', admin).expect(200)).body.data;
    expect(
      list
        .map((r: { key: string }) => r.key)
        .filter(
          (k: string) =>
            !k.startsWith('plan_') &&
            !k.startsWith('attendance_') &&
            !k.startsWith('leave_') &&
            !k.startsWith('visit_') &&
            !k.startsWith('expense_claim_') &&
            !k.startsWith('customer_verification_'),
        ),
    ).toEqual(['asset_high']); // + Phase 8 / 9 default rules
    await req(h, 'get', '/admin/studio/approval-rules', manager).expect(403);
    await req(h, 'get', '/admin/studio/approval-rules', field).expect(403);
    await req(h, 'get', '/admin/studio/approval-rules/NOT-A-KEY', admin).expect(404);
  });

  it('rule tester: matched rule, candidates with reasons, approvers and why — no side effects', async () => {
    const before = await h.owner.approvalRequest.count({ where: { tenantId: A.tenantId } });
    const hit = (
      await req(h, 'post', '/admin/studio/approval-rules/test', admin, {
        entityKey: 'asset',
        transition: 'issue',
        record: { amount: 9000 },
        requesterUserId: A.userId,
      }).expect(201)
    ).body.data;
    expect(hit.matched).toMatchObject({ ruleKey: 'asset_high', version: 1 });
    expect(hit.requester).toMatchObject({ id: A.userId, nodeId: A.nodeIds.ORG_REPORTING!.team });
    expect(hit.steps[0].approvers).toEqual([
      expect.objectContaining({
        userId: A.managerId,
        name: 'Sneha Kulkarni',
        via: 'ROUTE',
        reason: expect.objectContaining({ code: 'LEVELS_UP', params: expect.objectContaining({ depth: 1 }) }),
      }),
    ]);
    const miss = (
      await req(h, 'post', '/admin/studio/approval-rules/test', admin, {
        entityKey: 'asset',
        transition: 'issue',
        record: { amount: 10 },
        requesterUserId: A.userId,
      }).expect(201)
    ).body.data;
    expect(miss).toMatchObject({
      matched: null,
      steps: [],
      candidates: [{ ruleKey: 'asset_high', reason: 'CONDITION_FALSE' }],
    });
    // The manager as requester: never their own approver → the next person up (admin).
    const self = (
      await req(h, 'post', '/admin/studio/approval-rules/test', admin, {
        entityKey: 'asset',
        transition: 'issue',
        record: { amount: 9000 },
        requesterUserId: A.managerId,
      }).expect(201)
    ).body.data;
    expect(self.steps[0].approvers.map((a: { userId: string }) => a.userId)).toEqual([A.adminId]);
    expect(await h.owner.approvalRequest.count({ where: { tenantId: A.tenantId } })).toBe(before);
  });

  it('below the threshold the record moves; above it waits, routed to the manager; record locked while pending', async () => {
    const small = await newAsset(h, field, 1000);
    const view = (await req(h, 'get', `/entities/asset/records/${small.id}/workflow`, field).expect(200)).body.data;
    expect(view.available).toEqual([expect.objectContaining({ action: 'issue', needsApproval: false })]);
    const moved = await transition(h, field, small.id, 'issue', small.version).expect(201);
    expect(moved.body.data).toMatchObject({ outcome: 'APPLIED', record: { stateKey: 'ISSUED' } });

    const { record, requestId } = await pendingAsset(9000);
    expect(record).toMatchObject({ stateKey: 'REQUESTED' });
    const locked = await req(h, 'patch', `/entities/asset/records/${record.id}`, field, {
      data: { name: 'changed' },
      version: record.version,
    }).expect(409);
    expect(locked.body.error.details.reason).toBe('PENDING_APPROVAL');
    const noDelete = await req(h, 'delete', `/entities/asset/records/${record.id}`, admin, {
      version: record.version,
    }).expect(409);
    expect(noDelete.body.error.details.reason).toBe('PENDING_APPROVAL');

    const inbox = await req(h, 'get', '/approvals/inbox', manager).expect(200);
    const item = inbox.body.data.find((i: { id: string }) => i.id === requestId);
    expect(item).toMatchObject({
      entityKey: 'asset',
      recordId: record.id,
      action: 'issue',
      fromState: 'REQUESTED',
      toState: 'ISSUED',
      status: 'PENDING',
      requester: { id: A.userId, name: 'Field User' },
      step: { index: 0, count: 1, mode: 'ANY', overdue: false },
      mine: { via: 'ROUTE', delegatedFrom: null },
      version: 1,
    });
    expect(inbox.body.pagination).toMatchObject({ hasMore: false });
    // Phase 7 (GAPS 117): display labels travel with the item — no extra lookups in the inbox
    expect(item.entityLabels).toMatchObject({ en: expect.any(String) });
    expect(item).toHaveProperty('actionLabels');
    expect(item).toHaveProperty('fromStateLabels');
    expect(item).toHaveProperty('toStateLabels');
    expect(item).toHaveProperty('ruleLabels');
    // Field user: no inbox permission, but sees own requests.
    await req(h, 'get', '/approvals/inbox', field).expect(403);
    const mine = await req(h, 'get', '/approvals/inbox?box=requested', field).expect(200);
    expect(mine.body.data.map((i: { id: string }) => i.id)).toContain(requestId);

    const d = await detail(manager, requestId);
    expect(d.record).toMatchObject({ id: record.id, formKey: 'asset', formVersion: 1, stateKey: 'REQUESTED' });
    expect(d.record.data).toMatchObject({ amount: 9000 });
    expect(d.form.schema.fields.map((f: { key: string }) => f.key)).toContain('amount');
    expect(d.steps[0].approvers).toEqual([
      expect.objectContaining({
        userId: A.managerId,
        status: 'PENDING',
        reason: expect.objectContaining({ code: 'LEVELS_UP' }),
      }),
    ]);
    expect(d.history.map((x: { action: string }) => x.action)).toEqual(['SUBMIT']);
    expect(d.can).toMatchObject({ approve: true, reject: true, return: true, delegate: true, cancel: false });
    expect((await detail(field, requestId)).can).toMatchObject({ approve: false, cancel: true, comment: true });

    const self = await act(h, field, requestId, 'APPROVE', 1).expect(403);
    expect(self.body.error.details.reason).toBe('SELF_APPROVAL_FORBIDDEN');
    const stale = await act(h, manager, requestId, 'APPROVE', 7).expect(409);
    expect(stale.body.error.details).toMatchObject({ reason: 'REQUEST_CHANGED', currentVersion: 1 });
    // A comment never invalidates the version an approver is looking at.
    await act(h, field, requestId, 'COMMENT', 1, { comment: 'Urgent please' }).expect(201);
    const opId = randomUUID();
    const ok = await req(h, 'post', `/approvals/requests/${requestId}/actions`, manager, {
      action: 'APPROVE',
      version: 1,
      operationId: opId,
      comment: 'fine',
    }).expect(201);
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', replayed: false, version: 2 });
    const replay = await req(h, 'post', `/approvals/requests/${requestId}/actions`, manager, {
      action: 'APPROVE',
      version: 1,
      operationId: opId,
      comment: 'fine',
    }).expect(201);
    expect(replay.body.data).toMatchObject({ status: 'APPROVED', replayed: true });
    const twice = await act(h, manager, requestId, 'APPROVE', 2).expect(409);
    expect(twice.body.error.details).toMatchObject({ reason: 'ALREADY_DECIDED', status: 'APPROVED' });
    const reused = await req(h, 'post', `/approvals/requests/${requestId}/actions`, admin, {
      action: 'COMMENT',
      version: 2,
      operationId: opId,
      comment: 'x',
    }).expect(409);
    expect(reused.body.error.details.reason).toBe('OPERATION_ID_REUSED');

    const rec = (await req(h, 'get', `/entities/asset/records/${record.id}`, field).expect(200)).body.data;
    expect(rec).toMatchObject({ stateKey: 'ISSUED', pendingApprovalRequestId: null });
    const wf = (await req(h, 'get', `/entities/asset/records/${record.id}/workflow`, field).expect(200)).body.data;
    expect(wf.history.map((x: { outcome: string }) => x.outcome)).toEqual(['APPROVED', 'PENDING_APPROVAL']);
    expect(wf.history[0]).toMatchObject({ actorUserId: A.managerId, fromState: 'REQUESTED', toState: 'ISSUED' });
    const decided = await req(h, 'get', '/approvals/inbox?box=decided', manager).expect(200);
    expect(decided.body.data.map((i: { id: string }) => i.id)).toContain(requestId);
    const events = await h.owner.outboxEvent.findMany({
      where: { tenantId: A.tenantId, aggregateId: requestId },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((e) => e.eventType)).toEqual(['approval.requested', 'approval.decided']);
    const audit = await h.owner.auditLog.findMany({ where: { tenantId: A.tenantId, entityId: requestId } });
    expect(audit.map((a) => a.action).sort()).toEqual(['approval.approved', 'approval.requested']);
  });

  it('reject needs a reason and leaves the record; return lets the requester resubmit; cancel by the requester', async () => {
    const r1 = await pendingAsset();
    const noReason = await act(h, manager, r1.requestId, 'REJECT', 1).expect(400);
    expect(noReason.body.error.details[0]).toMatchObject({ path: 'comment', code: 'REQUIRED' });
    await act(h, manager, r1.requestId, 'REJECT', 1, { comment: 'Too expensive' }).expect(201);
    const rec1 = (await req(h, 'get', `/entities/asset/records/${r1.record.id}/workflow`, field).expect(200)).body.data;
    expect(rec1.state.code).toBe('REQUESTED');
    expect(rec1.history[0]).toMatchObject({ outcome: 'REJECTED', comment: 'Too expensive' });

    const r2 = await pendingAsset();
    await act(h, manager, r2.requestId, 'RETURN', 1, { comment: 'Attach the quote' }).expect(201);
    const back = (await req(h, 'get', `/entities/asset/records/${r2.record.id}`, field).expect(200)).body.data;
    expect(back).toMatchObject({ stateKey: 'REQUESTED', pendingApprovalRequestId: null });
    await req(h, 'patch', `/entities/asset/records/${r2.record.id}`, field, {
      data: { name: 'Laptop with quote' },
      version: back.version,
    }).expect(200);
    const again = await transition(h, field, r2.record.id, 'issue', back.version + 1).expect(201);
    expect(again.body.data.outcome).toBe('PENDING_APPROVAL');

    const cancelled = await act(h, field, again.body.data.record.pendingApprovalRequestId, 'CANCEL', 1).expect(201);
    expect(cancelled.body.data.status).toBe('CANCELLED');
    await act(h, manager, again.body.data.record.pendingApprovalRequestId, 'CANCEL', 2).expect(409);
    const wf = (await req(h, 'get', `/entities/asset/records/${r2.record.id}/workflow`, field).expect(200)).body.data;
    expect(wf.history.map((x: { outcome: string }) => x.outcome)).toEqual([
      'CANCELLED',
      'PENDING_APPROVAL',
      'RETURNED',
      'PENDING_APPROVAL',
    ]);
  });

  it('multi-step chain (priority wins): manager then admin; ALL step waits for every principal', async () => {
    await createRule(h, admin, 'asset_huge', 50000, {
      priority: 10,
      steps: [
        { route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY' },
        { route: { type: 'USERS', userIds: [A.adminId, A.managerId] }, mode: 'ALL' },
      ],
    });
    const { requestId } = await pendingAsset(80000);
    const d0 = await detail(manager, requestId);
    expect(d0).toMatchObject({ ruleKey: 'asset_huge', step: { index: 0, count: 2 } });
    expect(d0.steps.map((s: { status: string }) => s.status)).toEqual(['PENDING', 'WAITING']);
    const s1 = await act(h, manager, requestId, 'APPROVE', 1).expect(201);
    expect(s1.body.data).toMatchObject({ status: 'PENDING', stepIndex: 1, version: 2 });
    const partial = await act(h, admin, requestId, 'APPROVE', 2).expect(201);
    expect(partial.body.data).toMatchObject({ status: 'PENDING', stepIndex: 1, version: 2 });
    const done = await act(h, manager, requestId, 'APPROVE', 2).expect(201);
    expect(done.body.data).toMatchObject({ status: 'APPROVED', version: 3 });
    await req(h, 'post', '/admin/studio/approval-rules/asset_huge/deactivate', admin, {
      version: (await req(h, 'get', '/admin/studio/approval-rules/asset_huge', admin)).body.data.version,
      reason: 'done',
    }).expect(201);
  });

  it('delegation: the delegate decides on behalf; revoking removes pending delegate rows', async () => {
    const own = await req(h, 'post', '/approvals/delegations', manager, {
      toUserId: A.adminId,
      startsOn: A.today,
      endsOn: A.today,
      reason: 'On leave',
    }).expect(201);
    expect(own.body.data).toMatchObject({ status: 'ACTIVE', from: { id: A.managerId }, to: { id: A.adminId } });
    const overlap = await req(h, 'post', '/approvals/delegations', manager, {
      toUserId: A.adminId,
      startsOn: A.today,
      endsOn: A.today,
      reason: 'again',
    }).expect(409);
    expect(overlap.body.error.details.reason).toBe('OVERLAP');
    const forOther = await req(h, 'post', '/approvals/delegations', manager, {
      fromUserId: A.adminId,
      toUserId: A.managerId,
      startsOn: A.today,
      endsOn: A.today,
      reason: 'x',
    }).expect(403);
    expect(forOther.body.error.code).toBe('FORBIDDEN');

    const { requestId } = await pendingAsset();
    const del = await req(h, 'get', '/approvals/inbox?box=delegated', admin).expect(200);
    const item = del.body.data.find((i: { id: string }) => i.id === requestId);
    expect(item.mine).toMatchObject({ via: 'DELEGATED', delegatedFrom: { id: A.managerId } });
    const badge = (await req(h, 'get', '/approvals/inbox/count', admin).expect(200)).body.data;
    expect(badge.delegated).toBe(del.body.data.length);
    expect(badge.mine).toBeGreaterThanOrEqual(badge.delegated);
    await act(h, admin, requestId, 'APPROVE', 1).expect(201);
    const d = await detail(manager, requestId);
    expect(d.history[0]).toMatchObject({
      action: 'APPROVE',
      actor: { id: A.adminId },
      onBehalfOf: { id: A.managerId },
    });

    const second = await pendingAsset();
    await req(h, 'post', `/approvals/delegations/${own.body.data.id}/revoke`, manager, { reason: 'back' }).expect(201);
    const after = await detail(manager, second.requestId);
    expect(after.steps[0].approvers.find((a: { userId: string }) => a.userId === A.adminId).status).toBe('REMOVED');
    const gone = await act(h, admin, second.requestId, 'APPROVE', 1).expect(403);
    expect(gone.body.error.details.reason).toBe('NOT_APPROVER');
    await act(h, manager, second.requestId, 'APPROVE', 1).expect(201);
  });

  it('per-request delegation (DELEGATE action) and bulk decisions with per-item results', async () => {
    const a = await pendingAsset();
    const toField = await act(h, manager, a.requestId, 'DELEGATE', 1, {
      comment: 'please handle',
      delegateToUserId: A.userId,
    }).expect(400);
    expect(toField.body.error.details[0]).toMatchObject({ path: 'delegateToUserId', code: 'NOT_ELIGIBLE' });
    await act(h, manager, a.requestId, 'DELEGATE', 1, { comment: 'please handle', delegateToUserId: A.adminId }).expect(
      201,
    );
    expect((await detail(admin, a.requestId)).can.approve).toBe(true);

    const b = await pendingAsset();
    const c = await pendingAsset();
    await act(h, manager, c.requestId, 'APPROVE', 1).expect(201);
    const bulk = await req(h, 'post', '/approvals/bulk', manager, {
      action: 'APPROVE',
      items: [a, b, c].map((x) => ({ requestId: x.requestId, version: 1, operationId: randomUUID() })),
    }).expect(201);
    expect(bulk.body.data.results).toEqual([
      expect.objectContaining({ requestId: a.requestId, ok: true, status: 'APPROVED' }),
      expect.objectContaining({ requestId: b.requestId, ok: true, status: 'APPROVED' }),
      expect.objectContaining({
        requestId: c.requestId,
        ok: false,
        error: expect.objectContaining({ code: 'CONFLICT', reason: 'ALREADY_DECIDED' }),
      }),
    ]);
    const rejectNoReason = await req(h, 'post', '/approvals/bulk', manager, {
      action: 'REJECT',
      items: [{ requestId: a.requestId, version: 2, operationId: randomUUID() }],
    }).expect(400);
    expect(rejectNoReason.body.error.code).toBe('VALIDATION_FAILED');
    // Not for the field role (no bulk permission).
    await req(h, 'post', '/approvals/bulk', field, {
      action: 'APPROVE',
      items: [{ requestId: a.requestId, version: 2, operationId: randomUUID() }],
    }).expect(403);
    // Phase 10 (simulator report C1): bulk approval works on the manager's phone (catalogue channel BOTH)
    const d = await pendingAsset();
    const phone = await login(h, A.code, '9876543211');
    const onPhone = await req(h, 'post', '/approvals/bulk', phone, {
      action: 'APPROVE',
      items: [{ requestId: d.requestId, version: 1, operationId: randomUUID() }],
    }).expect(201);
    expect(onPhone.body.data.results).toEqual([expect.objectContaining({ requestId: d.requestId, ok: true })]);
  });

  it('re-routing: approver deactivated (hook); hierarchy.nodes_removed consumed once', async () => {
    const r1 = await pendingAsset();
    const u = (await req(h, 'get', `/admin/users/${A.managerId}`, admin).expect(200)).body.data;
    await req(h, 'patch', `/admin/users/${A.managerId}`, admin, {
      status: 'INACTIVE',
      reason: 'left',
      version: u.version,
    }).expect(200);
    const d1 = await detail(admin, r1.requestId);
    expect(
      d1.steps[0].approvers.map(
        (a: { userId: string; status: string; via: string }) => `${a.userId}:${a.status}:${a.via}`,
      ),
    ).toEqual([`${A.managerId}:REMOVED:ROUTE`, `${A.adminId}:PENDING:REROUTED`]);
    expect(d1.steps[0].approvers[1].reason).toMatchObject({ code: 'REROUTED', params: { cause: 'DEACTIVATED' } });
    expect(d1.version).toBe(1);
    const u2 = (await req(h, 'get', `/admin/users/${A.managerId}`, admin).expect(200)).body.data;
    await req(h, 'patch', `/admin/users/${A.managerId}`, admin, {
      status: 'ACTIVE',
      reason: 'back',
      version: u2.version,
    }).expect(200);
    manager = await webLogin(h, A.code, '9876543211');

    // nodes_removed (Phase 5 outbox) for the manager's node: the step is re-routed once, the event consumed once.
    const r2 = await pendingAsset();
    expect((await detail(manager, r2.requestId)).steps[0].approvers[0].userId).toBe(A.managerId);
    await h.owner.outboxEvent.create({
      data: {
        tenantId: A.tenantId,
        aggregateType: 'hierarchy',
        aggregateId: randomUUID(),
        eventType: 'hierarchy.nodes_removed',
        payload: {
          treeKey: 'ORG_REPORTING',
          removedNodeIds: [A.nodeIds.ORG_REPORTING!.mgr!],
          escalation: 'PARENT_THEN_ORG_ADMIN',
        },
      },
    });
    const first = await maintain(new Date());
    expect(first.nodeEvents).toBe(1);
    const d2 = await detail(admin, r2.requestId);
    expect(d2.steps[0].approvers.find((a: { userId: string }) => a.userId === A.managerId).status).toBe('REMOVED');
    expect(d2.history[0]).toMatchObject({
      action: 'REROUTE',
      details: expect.objectContaining({ cause: 'NODE_REMOVED' }),
    });
    const second = await maintain(new Date());
    expect(second.nodeEvents).toBe(0);
    // (the node still exists in this simulation, so the re-resolution finds the manager again, as REROUTED)
    expect(d2.steps[0].approvers.at(-1)).toMatchObject({ via: 'REROUTED', status: 'PENDING' });
    await act(
      h,
      d2.steps[0].approvers.at(-1).userId === A.adminId ? admin : manager,
      r2.requestId,
      'APPROVE',
      1,
    ).expect(201);
    await act(h, admin, r1.requestId, 'APPROVE', 1).expect(201);
  });

  it('SLA job: reminder once, escalation to the next level once per SLA period (idempotent)', async () => {
    const { requestId } = await pendingAsset();
    const t0 = Date.now();
    const at = (hours: number) => new Date(t0 + hours * 3_600_000 + 60_000);
    const before = await maintain(at(0));
    expect(before).toMatchObject({ reminders: 0, escalated: 0 });
    expect((await maintain(at(1))).reminders).toBeGreaterThanOrEqual(1);
    const again = await maintain(at(1));
    expect(again.reminders).toBe(0);
    const esc = await maintain(at(2));
    expect(esc.escalated).toBeGreaterThanOrEqual(1);
    expect((await maintain(at(2))).escalated).toBe(0);
    const d = await detail(admin, requestId);
    expect(d.steps[0]).toMatchObject({ escalationLevel: 1 });
    expect(d.steps[0].approvers.map((a: { userId: string; via: string }) => `${a.userId}:${a.via}`)).toEqual([
      `${A.managerId}:ROUTE`,
      `${A.adminId}:ESCALATED`,
    ]);
    expect(d.history.map((x: { action: string }) => x.action)).toEqual(['ESCALATE', 'REMIND', 'SUBMIT']);
    const reminders = await h.owner.outboxEvent.count({
      where: { tenantId: A.tenantId, aggregateId: requestId, eventType: 'approval.reminder' },
    });
    expect(reminders).toBe(1);
    await act(h, manager, requestId, 'APPROVE', 1).expect(201);
  });

  it('the job itself: reminds on one connection per step, two runs at once share the organization', async () => {
    const { requestId } = await pendingAsset();
    await h.owner.approvalStep.updateMany({
      where: { requestId },
      data: { startedAt: new Date(Date.now() - 3_900_000) },
    });
    const job = h.app.get(ApprovalsMaintenanceJob);
    const run = () => job.run({ asOf: A.today, asOfFixed: false, trigger: 'MANUAL', tenantId: A.tenantId });
    const work = h.app.get(ApprovalsService);
    const maintainTenant = work.maintainTenant.bind(work);
    let go!: () => void;
    let arrived!: () => void;
    const open = new Promise<void>((r) => (go = r));
    const reached = new Promise<void>((r) => (arrived = r));
    const spy = vi.spyOn(work, 'maintainTenant').mockImplementationOnce(async (...a) => {
      arrived();
      await open;
      return maintainTenant(...a);
    });
    const first = run();
    await reached;
    expect(await run()).toMatchObject({ organizations: 1, failed: 0, skipped: 1, reminders: 0 });
    go();
    const r = await first;
    spy.mockRestore();
    expect(r).toMatchObject({ failed: 0, skipped: 0 });
    expect(r.reminders).toBeGreaterThanOrEqual(1);
    const reminders = () =>
      h.owner.outboxEvent.count({
        where: { tenantId: A.tenantId, aggregateId: requestId, eventType: 'approval.reminder' },
      });
    expect(await reminders()).toBe(1);
    expect(await run()).toMatchObject({ failed: 0, skipped: 0 });
    expect(await reminders()).toBe(1);
    await act(h, manager, requestId, 'APPROVE', 1).expect(201);
  });

  it('approver out of scope is skipped; nobody left → 409 NO_APPROVER (never a stuck request)', async () => {
    await createRule(h, admin, 'asset_named', 0, {
      priority: 20,
      triggerActions: ['retire'],
      steps: [{ route: { type: 'USERS', userIds: [A.managerId] } }],
    });
    // The admin's own asset: the manager (REPORTING_SUBTREE) cannot see it, the admin cannot approve it.
    const r = await newAsset(h, admin, 10);
    await transition(h, admin, r.id, 'issue', r.version).expect(201);
    const t = await transition(h, admin, r.id, 'retire', r.version + 1, 'old').expect(409);
    expect(t.body.error.details).toMatchObject({ reason: 'NO_APPROVER', ruleKey: 'asset_named' });
    // The field user's asset: the manager covers it.
    const f = await newAsset(h, field, 10);
    await transition(h, field, f.id, 'issue', f.version).expect(201);
    const ok = await transition(h, field, f.id, 'retire', f.version + 1, 'broken').expect(201);
    expect(ok.body.data.outcome).toBe('PENDING_APPROVAL');
    const d = await detail(manager, ok.body.data.record.pendingApprovalRequestId);
    expect(d.steps[0].approvers.map((a: { userId: string }) => a.userId)).toEqual([A.managerId]);
    // Scope narrowed after routing (manager now OWN): the decision is refused, the job re-routes to the admin.
    const mgrRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'MANAGER' } });
    await h.owner.role.update({ where: { id: mgrRole.id }, data: { dataScope: 'OWN' } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    const refused = await act(h, manager, d.id, 'APPROVE', 1).expect(403);
    expect(refused.body.error.details).toMatchObject({ reason: 'NOT_APPROVER', scope: 'OUT_OF_SCOPE' });
    expect((await maintain(new Date())).rerouted).toBeGreaterThanOrEqual(1);
    const d2 = await detail(admin, d.id);
    expect(d2.steps[0].approvers.map((a: { userId: string; status: string }) => `${a.userId}:${a.status}`)).toEqual([
      `${A.managerId}:REMOVED`,
      `${A.adminId}:PENDING`,
    ]);
    await h.owner.role.update({ where: { id: mgrRole.id }, data: { dataScope: 'REPORTING_SUBTREE' } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    await act(h, admin, d.id, 'APPROVE', 1).expect(201);
  });

  it('tenant isolation: requests, rules and delegations of another organization are invisible', async () => {
    const B = await seedTestTenant(h, 'APB');
    const bAdmin = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    const { requestId } = await pendingAsset();
    await req(h, 'get', `/approvals/requests/${requestId}`, bAdmin).expect(404);
    const x = await act(h, bAdmin, requestId, 'APPROVE', 1);
    expect([403, 404]).toContain(x.status);
    await req(h, 'get', '/admin/studio/approval-rules/asset_high', bAdmin).expect(404);
    expect((await req(h, 'get', '/approvals/inbox?box=requested', bAdmin).expect(200)).body.data).toEqual([]);
    expect((await req(h, 'get', '/approvals/delegations?who=all', bAdmin).expect(200)).body.data).toEqual([]);
    const unrelated = await req(h, 'get', `/approvals/requests/${randomUUID()}`, manager).expect(404);
    expect(unrelated.body.error.code).toBe('NOT_FOUND');
    await act(h, manager, requestId, 'APPROVE', 1).expect(201);
  });

  // Last: it changes the reporting structure.
  it("re-routing on transfer (hook): the moved approver's pending step goes up to the next person", async () => {
    const r3 = await pendingAsset();
    const node = await req(
      h,
      'post',
      '/admin/hierarchy/nodes',
      { headers: { ...admin.headers, 'Idempotency-Key': randomUUID() } },
      {
        treeKey: 'ORG_REPORTING',
        parentId: A.nodeIds.ORG_REPORTING!.root,
        code: `MGR-X-${randomUUID().slice(0, 4)}`,
        name: 'Other desk',
        reason: 'test',
      },
    ).expect(200);
    await req(
      h,
      'post',
      `/admin/hierarchy/users/${A.managerId}/transfer`,
      { headers: { ...admin.headers, 'Idempotency-Key': randomUUID() } },
      {
        treeKey: 'ORG_REPORTING',
        toNodeId: node.body.data.id,
        reason: 'moved',
      },
    ).expect(200);
    const d3 = await detail(admin, r3.requestId);
    expect(d3.steps[0].approvers.map((a: { userId: string; status: string }) => `${a.userId}:${a.status}`)).toEqual([
      `${A.managerId}:REMOVED`,
      `${A.adminId}:PENDING`,
    ]);
    expect(d3.steps[0].approvers[1].reason.params.cause).toBe('TRANSFERRED');
    await act(h, admin, r3.requestId, 'APPROVE', 1).expect(201);
  });
});
