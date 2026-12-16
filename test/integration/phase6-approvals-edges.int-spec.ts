import { randomUUID } from 'node:crypto';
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Detail = Record<string, any>;
type Approver = {
  userId: string;
  status: string;
  via: string;
  reason: { code: string; params: Record<string, unknown> };
};
const ENTITY_KEYS = ['view', 'create', 'update'].map((a) => `entity.asset.${a}`);
const HOUR = 3_600_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const asDate = (day: string) => new Date(`${day}T00:00:00Z`);

/**
 * Approval engine edge cases (PHASE6_CONTRACT §5, §11.6, §11.8.4): ALL-mode decisions, escalation targets
 * (ORG_ADMIN → fallback, NONE), delegation validation / scheduling / expiry / entity scope, re-routing when the
 * requester's node is removed, and the approvals module switched off for the inbox, actions, studio and delegations.
 */
describeDb('Phase 6 — approval engine edge cases', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let manager: WebSession;
  let field: Session;
  const maintain = (now = new Date()) => h.app.get(ApprovalsService).maintainTenant(A.tenantId, now);
  const detail = async (s: { headers: Record<string, string> }, id: string): Promise<Detail> => {
    const data: Detail = (await req(h, 'get', `/approvals/requests/${id}`, s).expect(200)).body.data;
    return data;
  };
  const pendingAsset = async (amount: number) => {
    const r = await newAsset(h, field, amount);
    const t = await transition(h, field, r.id, 'issue', r.version).expect(201);
    expect(t.body.data.outcome).toBe('PENDING_APPROVAL');
    return { record: t.body.data.record, requestId: t.body.data.record.pendingApprovalRequestId as string };
  };
  const deactivate = async (key: string) => {
    const v = (await req(h, 'get', `/admin/studio/approval-rules/${key}`, admin).expect(200)).body.data.version;
    await req(h, 'post', `/admin/studio/approval-rules/${key}/deactivate`, admin, {
      version: v,
      reason: 'done',
    }).expect(201);
  };
  /** Approver rows as `user:status:via`, in a stable order (the API does not promise one inside a step). */
  const approvers = (d: Detail, step = 0) =>
    (d.steps[step].approvers as Approver[]).map((a) => `${a.userId}:${a.status}:${a.via}`).sort();
  const set = (...rows: string[]) => [...rows].sort();

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'APE');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, admin, { rule: false });
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', ENTITY_KEYS);
    await grantToRole(h, A.tenantId, 'MANAGER', [...ENTITY_KEYS, 'approval.delegation.manage']);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', ENTITY_KEYS);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  it('ALL step: one principal rejecting decides the request at once; the other cannot act afterwards', async () => {
    await createRule(h, admin, 'all_reject', 100_000, {
      priority: 30,
      steps: [{ route: { type: 'USERS', userIds: [A.adminId, A.managerId] }, mode: 'ALL' }],
    });
    const { record, requestId } = await pendingAsset(200_000);
    const d0 = await detail(manager, requestId);
    expect(d0).toMatchObject({ ruleKey: 'all_reject', step: { index: 0, count: 1, mode: 'ALL' } });
    expect(approvers(d0)).toEqual(set(`${A.adminId}:PENDING:ROUTE`, `${A.managerId}:PENDING:ROUTE`));
    const rejected = await act(h, manager, requestId, 'REJECT', 1, { comment: 'Over budget' }).expect(201);
    expect(rejected.body.data).toMatchObject({ status: 'REJECTED' });
    const late = await act(h, admin, requestId, 'APPROVE', rejected.body.data.version).expect(409);
    expect(late.body.error.details).toMatchObject({ reason: 'ALREADY_DECIDED', status: 'REJECTED' });
    const rec = (await req(h, 'get', `/entities/asset/records/${record.id}`, field).expect(200)).body.data;
    expect(rec).toMatchObject({ stateKey: 'REQUESTED', pendingApprovalRequestId: null });
    await deactivate('all_reject');
  });

  it('ALL step escalated to the fallback approvers (ORG_ADMIN): the escalated approval completes the step', async () => {
    await createRule(h, admin, 'all_escalate', 100_000, {
      priority: 30,
      steps: [
        {
          route: { type: 'USERS', userIds: [A.managerId] },
          mode: 'ALL',
          slaHours: 1,
          reminderHours: [],
          escalation: 'ORG_ADMIN',
        },
      ],
    });
    const { record, requestId } = await pendingAsset(200_000);
    const t0 = Date.now();
    expect((await maintain(new Date(t0 + 30 * 60_000))).escalated).toBe(0);
    expect((await maintain(new Date(t0 + HOUR + 60_000))).escalated).toBe(1);
    const d = await detail(admin, requestId);
    expect(d.steps[0].escalationLevel).toBe(1);
    expect(approvers(d)).toEqual(set(`${A.managerId}:PENDING:ROUTE`, `${A.adminId}:PENDING:ESCALATED`));
    const escalated = (d.steps[0].approvers as Approver[]).find((a) => a.via === 'ESCALATED')!;
    expect(escalated.reason).toMatchObject({ code: 'ESCALATED', params: { to: 'FALLBACK' } });
    const escalations = await h.owner.approvalEscalation.findMany({ where: { tenantId: A.tenantId, requestId } });
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ cause: 'SLA', fromUserIds: [A.managerId], toUserIds: [A.adminId] });
    const done = await act(h, admin, requestId, 'APPROVE', 1).expect(201);
    expect(done.body.data).toMatchObject({ status: 'APPROVED' });
    const rec = (await req(h, 'get', `/entities/asset/records/${record.id}`, field).expect(200)).body.data;
    expect(rec.stateKey).toBe('ISSUED');
    await deactivate('all_escalate');
  });

  it('escalation NONE: an overdue step stays with its approvers; the inbox overdue filter shows it', async () => {
    await createRule(h, admin, 'no_escalation', 100_000, {
      priority: 30,
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, slaHours: 0.25, reminderHours: [], escalation: 'NONE' }],
    });
    const { requestId } = await pendingAsset(200_000);
    const totals = await maintain(new Date(Date.now() + 5 * HOUR));
    expect(totals.escalated).toBe(0);
    const d = await detail(manager, requestId);
    expect(d.steps[0].escalationLevel).toBe(0);
    expect(approvers(d)).toEqual(set(`${A.managerId}:PENDING:ROUTE`));
    // dueAt is 15 min after submit: wait until it passes in real time is not needed — move it into the past.
    await h.owner.approvalStep.updateMany({ where: { requestId }, data: { dueAt: new Date(Date.now() - 60_000) } });
    const overdue = (await req(h, 'get', '/approvals/inbox?overdue=true', manager).expect(200)).body.data;
    const item = overdue.find((i: { id: string }) => i.id === requestId);
    expect(item.step).toMatchObject({ overdue: true });
    const onTime = (await req(h, 'get', '/approvals/inbox?overdue=false', manager).expect(200)).body.data;
    expect(onTime.map((i: { id: string }) => i.id)).not.toContain(requestId);
    // §11.10.3 badge counts = the rows of the same boxes (one aggregate, no page download).
    const count = (await req(h, 'get', '/approvals/inbox/count', manager).expect(200)).body.data;
    const mineAll = (await req(h, 'get', '/approvals/inbox?box=mine&limit=100', manager).expect(200)).body.data;
    const delegatedAll = (await req(h, 'get', '/approvals/inbox?box=delegated&limit=100', manager).expect(200)).body
      .data;
    expect(count).toEqual({ mine: mineAll.length, delegated: delegatedAll.length, overdue: overdue.length });
    expect(count.overdue).toBeGreaterThanOrEqual(1);
    expect((await maintain(new Date(Date.now() + 10 * HOUR))).escalated).toBe(0);
    await act(h, manager, requestId, 'APPROVE', 1).expect(201);
    await deactivate('no_escalation');
  });

  it('delegation input checks: end before start, self, past period, ineligible delegate, `all` needs rule.manage, revoke twice', async () => {
    const post = (s: { headers: Record<string, string> }, body: object) =>
      req(h, 'post', '/approvals/delegations', s, body);
    const code = (r: { body: { error: { details: unknown } } }) => {
      const d = r.body.error.details as { code?: string; reason?: string }[] | { reason?: string };
      return Array.isArray(d) ? d.map((x) => x.code ?? x.reason) : [d.reason];
    };
    const before = await post(manager, {
      toUserId: A.adminId,
      startsOn: addDays(A.today, 3),
      endsOn: addDays(A.today, 2),
      reason: 'x',
    }).expect(400);
    expect(code(before)).toContain('BEFORE_START');
    const self = await post(manager, { toUserId: A.managerId, startsOn: A.today, endsOn: A.today, reason: 'x' }).expect(
      400,
    );
    expect(code(self)).toContain('SELF');
    const past = await post(manager, {
      toUserId: A.adminId,
      startsOn: addDays(A.today, -5),
      endsOn: addDays(A.today, -1),
      reason: 'x',
    }).expect(400);
    expect(code(past)).toContain('IN_PAST');
    const unknown = await post(manager, {
      toUserId: randomUUID(),
      startsOn: A.today,
      endsOn: A.today,
      reason: 'x',
    }).expect(400);
    expect(code(unknown)).toContain('NOT_ELIGIBLE');
    await req(h, 'get', '/approvals/delegations?who=all', manager).expect(403);
    expect((await req(h, 'get', '/approvals/delegations?who=all', admin).expect(200)).body.data).toEqual([]);

    const d = await post(manager, { toUserId: A.adminId, startsOn: A.today, endsOn: A.today, reason: 'leave' }).expect(
      201,
    );
    await req(h, 'post', `/approvals/delegations/${d.body.data.id}/revoke`, manager, { reason: 'back' }).expect(201);
    const again = await req(h, 'post', `/approvals/delegations/${d.body.data.id}/revoke`, manager, {
      reason: 'back',
    }).expect(409);
    expect(again.body.error.details).toMatchObject({ reason: 'NO_CHANGE' });
    const mine = (await req(h, 'get', '/approvals/delegations?who=mine', manager).expect(200)).body.data;
    expect(mine.find((x: { id: string }) => x.id === d.body.data.id).status).toBe('REVOKED');
    const audit = await h.owner.auditLog.findMany({ where: { tenantId: A.tenantId, entityId: d.body.data.id } });
    expect(audit.map((a) => a.action).sort()).toEqual(['approval.delegation_created', 'approval.delegation_revoked']);
  });

  it('scheduled delegation: no delegate before it starts, added by the job once it starts; expired ones are not applied', async () => {
    await createRule(h, admin, 'deleg_rule', 100_000, {
      priority: 30,
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, reminderHours: [] }],
    });
    const created = await req(h, 'post', '/approvals/delegations', manager, {
      toUserId: A.adminId,
      startsOn: addDays(A.today, 1),
      endsOn: addDays(A.today, 2),
      reason: 'Training next week',
    }).expect(201);
    const id = created.body.data.id as string;
    expect(created.body.data.status).toBe('SCHEDULED');
    const r1 = await pendingAsset(200_000);
    expect(approvers(await detail(manager, r1.requestId))).toEqual(set(`${A.managerId}:PENDING:ROUTE`));
    expect((await maintain()).delegatesAdded).toBe(0);

    // The day comes (simulated by moving the period onto the organization day): the job adds the delegate once.
    await h.owner.approvalDelegation.update({
      where: { id },
      data: { startsOn: asDate(A.today), endsOn: asDate(addDays(A.today, 1)) },
    });
    const t = await maintain();
    expect(t.delegatesAdded).toBeGreaterThanOrEqual(1);
    expect((await maintain()).delegatesAdded).toBe(0);
    const d1 = await detail(manager, r1.requestId);
    expect(approvers(d1)).toEqual(set(`${A.managerId}:PENDING:ROUTE`, `${A.adminId}:PENDING:DELEGATED`));
    const delegate = (d1.steps[0].approvers as Approver[]).find((a) => a.via === 'DELEGATED')!;
    expect(delegate.reason).toMatchObject({ code: 'DELEGATED', params: { fromUserId: A.managerId } });
    const list = (await req(h, 'get', '/approvals/delegations?who=mine', manager).expect(200)).body.data;
    expect(list.find((x: { id: string }) => x.id === id).status).toBe('ACTIVE');

    // The period is over: listed as EXPIRED and never added to new requests.
    await h.owner.approvalDelegation.update({
      where: { id },
      data: { startsOn: asDate(addDays(A.today, -3)), endsOn: asDate(addDays(A.today, -1)) },
    });
    const expired = (await req(h, 'get', '/approvals/delegations?who=mine', manager).expect(200)).body.data;
    expect(expired.find((x: { id: string }) => x.id === id).status).toBe('EXPIRED');
    const r2 = await pendingAsset(200_000);
    expect(approvers(await detail(manager, r2.requestId))).toEqual(set(`${A.managerId}:PENDING:ROUTE`));
    await maintain();
    expect(approvers(await detail(manager, r2.requestId))).toEqual(set(`${A.managerId}:PENDING:ROUTE`));
    // A new delegation for the same person no longer overlaps the expired one.
    const next = await req(h, 'post', '/approvals/delegations', manager, {
      toUserId: A.adminId,
      startsOn: addDays(A.today, 5),
      endsOn: addDays(A.today, 6),
      reason: 'again',
    }).expect(201);
    await req(h, 'post', `/approvals/delegations/${next.body.data.id}/revoke`, manager, { reason: 'x' }).expect(201);
    await act(h, manager, r1.requestId, 'APPROVE', 1).expect(201);
    await act(h, manager, r2.requestId, 'APPROVE', 1).expect(201);
    await deactivate('deleg_rule');
  });

  it('a delegation limited to other entities is not applied to this entity', async () => {
    await createRule(h, admin, 'deleg_scope', 100_000, {
      priority: 30,
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, reminderHours: [] }],
    });
    const created = await req(h, 'post', '/approvals/delegations', manager, {
      toUserId: A.adminId,
      startsOn: A.today,
      endsOn: A.today,
      entityKeys: ['work_order'],
      reason: 'only work orders',
    }).expect(201);
    // Entity keys are checked for format only (§11.6: a delegation may name entities published later).
    expect(created.body.data.entityKeys).toEqual(['work_order']);
    const r = await pendingAsset(200_000);
    expect(approvers(await detail(manager, r.requestId))).toEqual(set(`${A.managerId}:PENDING:ROUTE`));
    await req(h, 'post', `/approvals/delegations/${created.body.data.id}/revoke`, manager, { reason: 'x' }).expect(201);
    await act(h, manager, r.requestId, 'APPROVE', 1).expect(201);
    // Limited to this entity: applied at once (it starts today).
    const own = await req(h, 'post', '/approvals/delegations', manager, {
      toUserId: A.adminId,
      startsOn: A.today,
      endsOn: A.today,
      entityKeys: ['asset'],
      reason: 'assets only',
    }).expect(201);
    const r2 = await pendingAsset(200_000);
    expect(approvers(await detail(manager, r2.requestId))).toEqual(
      set(`${A.managerId}:PENDING:ROUTE`, `${A.adminId}:PENDING:DELEGATED`),
    );
    await req(h, 'post', `/approvals/delegations/${own.body.data.id}/revoke`, manager, { reason: 'x' }).expect(201);
    expect(approvers(await detail(manager, r2.requestId))).toEqual(
      set(`${A.managerId}:PENDING:ROUTE`, `${A.adminId}:REMOVED:DELEGATED`),
    );
    await act(h, manager, r2.requestId, 'APPROVE', 1).expect(201);
    await deactivate('deleg_scope');
  });

  it("requester's node removed (hierarchy.nodes_removed): re-resolved parent first, REROUTE logged, consumed once", async () => {
    await createRule(h, admin, 'node_rule', 100_000, {
      priority: 30,
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, reminderHours: [] }],
    });
    const { requestId } = await pendingAsset(200_000);
    const eventId = randomUUID();
    await h.owner.outboxEvent.create({
      data: {
        tenantId: A.tenantId,
        aggregateType: 'hierarchy',
        aggregateId: eventId,
        eventType: 'hierarchy.nodes_removed',
        payload: {
          treeKey: 'ORG_REPORTING',
          removedNodeIds: [A.nodeIds.ORG_REPORTING!.team!],
          escalation: 'PARENT_THEN_ORG_ADMIN',
        },
      },
    });
    expect((await maintain()).nodeEvents).toBe(1);
    expect((await maintain()).nodeEvents).toBe(0);
    const d = await detail(admin, requestId);
    expect(d.history[0]).toMatchObject({
      action: 'REROUTE',
      details: expect.objectContaining({ cause: 'NODE_REMOVED' }),
    });
    const pending = (d.steps[0].approvers as Approver[]).filter((a) => a.status === 'PENDING');
    expect(pending.length).toBeGreaterThanOrEqual(1);
    // The node still exists in this simulation and the manager sits on its parent: re-resolution (parent first)
    // keeps the same qualified approver, so the step is unchanged; the event is logged and consumed once.
    expect(pending.map((p) => p.userId)).toEqual([A.managerId]);
    expect(d.history[0].details).toMatchObject({ cause: 'NODE_REMOVED', added: [], removed: [] });
    // The request version does not move on re-routing (§11.6 actions, rule 3).
    expect(d.version).toBe(1);
    await act(h, manager, requestId, 'APPROVE', 1).expect(201);
    await deactivate('node_rule');
  });

  // Last: switches the module off for the organization.
  it('approvals module off: inbox, actions, delegations and rule studio answer 403; back on, they work again', async () => {
    await createRule(h, admin, 'mod_rule', 100_000, {
      priority: 30,
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, reminderHours: [] }],
    });
    const { requestId } = await pendingAsset(200_000);
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'approvals', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const calls: [string, ReturnType<typeof req>][] = [
      ['inbox', req(h, 'get', '/approvals/inbox', manager)],
      ['count', req(h, 'get', '/approvals/inbox/count', manager)],
      ['detail', req(h, 'get', `/approvals/requests/${requestId}`, manager)],
      ['action', act(h, manager, requestId, 'APPROVE', 1)],
      ['delegations', req(h, 'get', '/approvals/delegations?who=mine', manager)],
      [
        'delegate',
        req(h, 'post', '/approvals/delegations', manager, {
          toUserId: A.adminId,
          startsOn: A.today,
          endsOn: A.today,
          reason: 'x',
        }),
      ],
      ['rules', req(h, 'get', '/admin/studio/approval-rules', admin)],
      [
        'tester',
        req(h, 'post', '/admin/studio/approval-rules/test', admin, {
          entityKey: 'asset',
          transition: 'issue',
          record: { amount: 1 },
          requesterUserId: A.userId,
        }),
      ],
    ];
    for (const [name, call] of calls) {
      const r = await call;
      expect(r.status, name).toBe(403);
      // §11.10.4: every route of the disabled module answers the entitlement error, including the routes guarded by
      // an `approvals` permission (delegations, rule studio, tester) — the permission is missing because the module is off.
      expect(r.body.error, name).toMatchObject({
        code: 'MODULE_NOT_ENABLED',
        details: { key: 'approvals', upgradeHint: true },
      });
    }
    // Nothing was decided while off.
    expect((await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('PENDING');
    await h.owner.tenantEntitlementOverride.deleteMany({ where: { tenantId: A.tenantId, featureKey: 'approvals' } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await req(h, 'get', '/approvals/inbox', manager).expect(200);
    await req(h, 'get', '/approvals/inbox/count', manager).expect(200);
    await act(h, manager, requestId, 'APPROVE', 1).expect(201);
    await deactivate('mod_rule');
  });
});
