import { randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
import { FieldMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { act, req } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const L = (en: string) => ({ en, hi: en, mr: en });
const DOC = ['view', 'create', 'update'].map((a) => `entity.doc.${a}`);
type Rec = { id: string; version: number; stateKey: string; sla?: { dueAt: string; overdue: boolean } | null };
type InboxItem = {
  id: string;
  entityKey: string;
  version: number;
  period: { start: string; end: string; label: string } | null;
  amount: { value: number; currency: string } | null;
  subject: { id: string; name: string } | null;
};

/**
 * PHASE9_CONTRACT §9: inbox `period` / `amount` / `subject`; customer onboarding verification through the engine
 * (inactive rule switched on; the direct verify closes a pending request); workflow side effects createTask + startSla
 * (timers, half-time reminder, breach, stop on state exit, `sla` on records); direct reassignment of a waiting
 * carry-forward (with and without an approval rule); verificationCategory filter.
 */
describeDb('Phase 9 module 9 — approvals completion, side effects, carried gaps (§9)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let mgrId = '';
  let dispatcher: OutboxDispatcher;

  const send = (path: string, body: object, s: WebSession | Session) =>
    h
      .http()
      .post(`/api/v1${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`/api/v1${path}`).set(s.headers);
  const inbox = async (s: WebSession) => (await get('/approvals/inbox', s).expect(200)).body.data as InboxItem[];

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9AP');
    B = await seedTestTenant(h, 'P9AQ');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    dispatcher = h.app.get(OutboxDispatcher);
    // a small entity whose workflow starts an SLA in REVIEW and creates a task for the owner's manager on approve
    await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'doc_flow',
      labels: L('Doc flow'),
      definition: {
        states: [
          { code: 'DRAFT', category: 'OPEN', labels: L('Draft'), initial: true },
          {
            code: 'REVIEW',
            category: 'IN_PROGRESS',
            labels: L('Review'),
            onEnter: [{ type: 'startSla', config: { hours: 4 } }],
          },
          { code: 'OK', category: 'DONE', labels: L('OK'), terminal: true },
        ],
        transitions: [
          { from: 'DRAFT', to: 'REVIEW', action: 'submit' },
          {
            from: 'REVIEW',
            to: 'OK',
            action: 'approve',
            sideEffects: [
              { type: 'createTask', config: { title: 'File the doc', assignTo: 'MANAGER', dueInHours: 8 } },
            ],
          },
        ],
      },
      reason: 'docs',
    }).expect(201);
    await req(h, 'post', '/admin/studio/workflows/doc_flow/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req(h, 'post', '/admin/studio/entities', admin, {
      key: 'doc',
      labels: L('Doc'),
      pluralLabels: L('Docs'),
      definition: {
        schema: { schemaVersion: 1, fields: [{ key: 'name', type: 'text', labels: L('Name'), required: true }] },
        titleTemplate: '{name}',
        searchFields: ['name'],
        workflowKey: 'doc_flow',
      },
      reason: 'docs',
    }).expect(201);
    await req(h, 'post', '/admin/studio/entities/doc/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', DOC);
    await grantToRole(h, A.tenantId, 'MANAGER', DOC);
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
  });
  afterAll(async () => h?.close());

  it('inbox rows: period, amount (claims), subject; leave period range', async () => {
    const from = addDays(A.today, 7);
    const to = addDays(A.today, 8);
    const [lv] = (
      await send(
        '/mobile/sync/push',
        {
          operations: [
            syncOp({
              entity: 'leave_request',
              op: 'CREATE',
              payload: { typeCode: 'UNPAID', fromDate: from, toDate: to, reason: 'Family function' },
            }),
          ],
        },
        field,
      ).expect(200)
    ).body.data.results as { status: string; serverRecord?: { approvalRequestId?: string | null } }[];
    expect(lv!.status).toBe('ACCEPTED');
    const reqId = lv!.serverRecord!.approvalRequestId!;
    const item = (await inbox(mgr)).find((i) => i.id === reqId)!;
    expect(item).toMatchObject({
      entityKey: 'leave_request',
      period: { start: from, end: to },
      amount: null,
      subject: { id: A.userId, name: expect.any(String) as string },
    });
    const detail = (await get(`/approvals/requests/${reqId}`, mgr).expect(200)).body.data as InboxItem;
    expect(detail.period).toEqual(item.period);
    expect(detail.subject?.id).toBe(A.userId);
  });

  it('customer verification through the engine (rule on); direct verify closes a pending request; category filter', async () => {
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'customer_verification_manager' },
      data: { status: 'ACTIVE' },
    });
    const mk = async (name: string, phone: string) => {
      const id = randomUUID();
      const [r] = (
        await send(
          '/mobile/sync/push',
          {
            operations: [
              syncOp({
                entity: 'customer',
                op: 'CREATE',
                entityId: id,
                payload: { name, phone, type: 'RETAILER', city: 'Nashik', lat: 19.98 + Math.random() / 10, lng: 73.77 },
              }),
            ],
          },
          field,
        ).expect(200)
      ).body.data.results as { status: string }[];
      expect(r!.status).toBe('ACCEPTED');
      return id;
    };
    const c1 = await mk('Engine Verify One', '9911002201');
    const c2 = await mk('Engine Verify Two', '9911002202');
    const items = (await inbox(mgr)).filter((i) => i.entityKey === 'customer_verification');
    expect(items.length).toBe(2);
    const one = items.find((i) => (i as unknown as { title: string }).title === 'Engine Verify One')!;
    expect(one.subject?.id).toBe(A.userId);
    // the creator (owner) can never decide it: the field user is no approver anyway; the manager approves
    await act(h, mgr, one.id, 'APPROVE', one.version).expect(201);
    const after = (await get(`/admin/customers/${c1}`, admin).expect(200)).body.data as {
      verificationStatus: string;
      verificationCategory: string;
    };
    expect(after.verificationCategory).toBe('DONE');
    // waiting ones by category
    const waiting = (await get('/admin/customers?verificationCategory=OPEN&pageSize=100', admin).expect(200)).body
      .data as { id: string }[];
    expect(waiting.map((c) => c.id)).toContain(c2);
    expect(waiting.map((c) => c.id)).not.toContain(c1);
    // the direct decision closes the pending request
    await send(`/admin/customers/${c2}/verify`, { decision: 'APPROVE', comment: 'Seen' }, admin).expect(200);
    const two = await h.owner.approvalRequest.findFirstOrThrow({
      where: { tenantId: A.tenantId, entityKey: 'customer_verification', recordId: c2 },
    });
    expect(two.status).toBe('CANCELLED');
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'customer_verification_manager' },
      data: { status: 'INACTIVE' },
    });
  });

  it('workflow side effects: SLA timer (reminder, breach, stop on exit, record sla) and createTask for the manager', async () => {
    const r = (await req(h, 'post', '/entities/doc/records', field, { data: { name: 'Doc 1' } }).expect(201)).body
      .data as Rec;
    const t = await req(h, 'post', `/entities/doc/records/${r.id}/transitions`, field, {
      operationId: randomUUID(),
      transition: 'submit',
      version: r.version,
    }).expect(201);
    expect(t.body.data.record.stateKey).toBe('REVIEW');
    await dispatcher.drain(new Date(), { tenantId: A.tenantId });
    const timer = await h.owner.slaTimer.findFirstOrThrow({ where: { tenantId: A.tenantId, recordId: r.id } });
    expect(timer.dueAt.getTime() - timer.startedAt.getTime()).toBe(4 * 3_600_000);
    const shown = (await req(h, 'get', `/entities/doc/records/${r.id}`, field).expect(200)).body.data as Rec;
    expect(shown.sla).toEqual({ dueAt: timer.dueAt.toISOString(), overdue: false });
    const job = h.app.get(FieldMaintenanceJob);
    // half time → reminder to the owner; past due → breach to owner + manager
    const half = new Date(timer.startedAt.getTime() + 2.5 * 3_600_000);
    expect((await job.runTenant(A.tenantId, { only: ['slaTimers'], now: half })).slaReminded).toBe(1);
    const late = new Date(timer.startedAt.getTime() + 5 * 3_600_000);
    expect((await job.runTenant(A.tenantId, { only: ['slaTimers'], now: late })).slaBreached).toBe(1);
    const notes = await h.owner.outboxEvent.findMany({
      where: { tenantId: A.tenantId, aggregateId: r.id, eventType: 'notification.requested' },
    });
    const keys = notes.map((n) => (n.payload as { templateKey: string; recipients: string[] }).templateKey).sort();
    expect(keys).toEqual(['workflow.sla_breached', 'workflow.sla_reminder']);
    const breach = notes.find((n) => (n.payload as { templateKey: string }).templateKey === 'workflow.sla_breached')!;
    expect((breach.payload as { recipients: string[] }).recipients.sort()).toEqual([A.userId, mgrId].sort());
    // approve → leaves REVIEW: timer stopped, task created for the owner's manager
    const cur = (await req(h, 'get', `/entities/doc/records/${r.id}`, field).expect(200)).body.data as Rec;
    await req(h, 'post', `/entities/doc/records/${r.id}/transitions`, mgr, {
      operationId: randomUUID(),
      transition: 'approve',
      version: cur.version,
    }).expect(201);
    expect((await h.owner.slaTimer.findUniqueOrThrow({ where: { id: timer.id } })).stoppedAt).not.toBeNull();
    await dispatcher.drain(new Date(), { tenantId: A.tenantId });
    await dispatcher.drain(new Date(), { tenantId: A.tenantId }); // idempotent: a second pass adds nothing
    const tasks = await h.owner.task.findMany({ where: { tenantId: A.tenantId, sourceRecordId: r.id } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ title: 'File the doc', assigneeUserId: mgrId, sourceEntityKey: 'doc' });
    // the other organization never sees the timer table rows
    expect(await h.owner.slaTimer.count({ where: { tenantId: B.tenantId } })).toBe(0);
  });

  it('reassign a waiting carry-forward: chain + old closed; 409 not waiting; approval when a rule asks; isolation', async () => {
    const mk = () =>
      h.owner.carryForwardRecord.create({
        data: {
          tenantId: A.tenantId,
          decision: 'CARRY_FORWARD',
          fromVisitId: A.visitIds[0],
          customerId: A.customerIds[0],
          originalUserId: A.userId,
          originalDate: new Date(`${A.today}T00:00:00Z`),
          newUserId: A.userId,
          newDate: new Date(`${addDays(A.today, 14)}T00:00:00Z`),
          reasonCode: 'ABSENT',
          chainCount: 1,
        },
      });
    const w = await mk();
    // web ask (§11.12): rows carry `version`; a stale version → 409 VERSION_CONFLICT, nothing changed
    const listed = (await get('/admin/carry-forwards?waiting=true&pageSize=100', admin).expect(200)).body.data as {
      id: string;
      version: number;
    }[];
    const v0 = listed.find((x) => x.id === w.id)!.version;
    expect(typeof v0).toBe('number');
    const stale = await send(
      `/admin/carry-forwards/${w.id}/reassign`,
      { version: v0 + 1, userId: mgrId, reason: 'stale' },
      admin,
    ).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    expect((await h.owner.carryForwardRecord.findUniqueOrThrow({ where: { id: w.id } })).closedAt).toBeNull();
    // no carry_forward rule for reassign in the defaults → applied at once
    const row = (
      await send(
        `/admin/carry-forwards/${w.id}/reassign`,
        { version: v0, userId: mgrId, reason: 'Covers the route' },
        admin,
      ).expect(200)
    ).body.data as { id: string; newUserId: string; chainCount: number; decision: string };
    expect(row).toMatchObject({ newUserId: mgrId, chainCount: 2, decision: 'REASSIGN', pendingRequestId: null });
    const old = await h.owner.carryForwardRecord.findUniqueOrThrow({ where: { id: w.id } });
    expect(old.closedAt).not.toBeNull();
    expect(old.supersededById).toBe(row.id);
    // closed one is not waiting any more; it is not listed as waiting either
    const again = await send(`/admin/carry-forwards/${w.id}/reassign`, { userId: A.userId, reason: 'x' }, admin).expect(
      409,
    );
    expect(again.body.error.details.reason).toBe('NOT_WAITING');
    const list = (await get('/admin/carry-forwards?waiting=true&pageSize=100', admin).expect(200)).body.data as {
      id: string;
    }[];
    expect(list.map((x) => x.id)).toContain(row.id);
    expect(list.map((x) => x.id)).not.toContain(w.id);
    // same user / past date / other organization
    await send(`/admin/carry-forwards/${row.id}/reassign`, { userId: mgrId, reason: 'x' }, admin).expect(400);
    await send(
      `/admin/carry-forwards/${row.id}/reassign`,
      { userId: A.userId, date: addDays(A.today, -1), reason: 'x' },
      admin,
    ).expect(400);
    await send(`/admin/carry-forwards/${row.id}/reassign`, { userId: B.userId, reason: 'x' }, adminB).expect(404);
    // the field user has no exception.record.action
    await send(`/admin/carry-forwards/${row.id}/reassign`, { userId: A.userId, reason: 'x' }, field).expect(403);
    // an organization rule on carry_forward reassign → approval first, then applied by the decision
    const adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } })).id;
    await req(h, 'post', '/admin/studio/approval-rules', admin, {
      key: 'cf_reassign',
      labels: L('Reassign needs approval'),
      entityKey: 'carry_forward',
      definition: { triggerActions: ['reassign'], steps: [{ route: { type: 'USERS', userIds: [adminId] } }] },
      reason: 'control',
    }).expect(201);
    await req(h, 'post', '/admin/studio/approval-rules/cf_reassign/publish', admin, {
      version: 1,
      reason: 'go',
    }).expect(201);
    const w2 = await mk();
    const pend = (
      await send(`/admin/carry-forwards/${w2.id}/reassign`, { userId: mgrId, reason: 'Covers' }, mgr).expect(200)
    ).body.data as {
      id: string;
      newUserId: string;
      pendingRequestId: string | null;
      pendingAction: Record<string, unknown> | null;
    };
    const p = await h.owner.carryForwardRecord.findUniqueOrThrow({ where: { id: w2.id } });
    expect(p.pendingRequestId).not.toBeNull();
    // the answer says it was routed (no inference from newUserId)
    expect(pend).toMatchObject({
      id: w2.id,
      newUserId: A.userId,
      pendingRequestId: p.pendingRequestId,
      pendingAction: { action: 'REASSIGN', userId: mgrId, reason: 'Covers' },
    });
    await send(`/admin/carry-forwards/${w2.id}/reassign`, { userId: mgrId, reason: 'again' }, mgr).expect(409);
    const it = (await inbox(admin)).find((i) => i.id === p.pendingRequestId)!;
    await act(h, admin, it.id, 'APPROVE', it.version).expect(201);
    const done = await h.owner.carryForwardRecord.findUniqueOrThrow({ where: { id: w2.id } });
    expect(done.closedAt).not.toBeNull();
    expect(done.pendingRequestId).toBeNull();
    const next = await h.owner.carryForwardRecord.findUniqueOrThrow({ where: { id: done.supersededById! } });
    expect(next.newUserId).toBe(mgrId);
  });
});
