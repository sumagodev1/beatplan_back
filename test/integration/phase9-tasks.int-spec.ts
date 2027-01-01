import { randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
import { FieldMaintenanceJob } from '../../src/jobs/field-jobs.js';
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
import { weeklyOffAfter } from '../support/weekly-off.js';

const api = '/api/v1';
type Res = {
  status: string;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
type Row = { id: string; status: string; version: number; batchId: string; assignee: { id: string } };

describeDb('Phase 9 module 7 — tasks (§7 / §11.7)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let mgrId = '';
  let taskId = '';

  const send = (path: string, body: object, s: WebSession | Session, method: 'post' | 'patch' = 'post') =>
    h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[], s: Session = field) =>
    (await send('/mobile/sync/push', { operations: ops }, s).expect(200)).body.data.results as Res[];
  const version = async (id: string) => (await h.owner.task.findUniqueOrThrow({ where: { id } })).version;
  const act = async (id: string, action: string, payload: Record<string, unknown> = {}) =>
    (
      await push([
        syncOp({ entity: 'task', entityId: id, op: 'ACTION', action, baseVersion: await version(id), payload }),
      ])
    )[0]!;
  const due = () => new Date(Date.now() + 2 * 86_400_000).toISOString();

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9T');
    // the week is generated with work due today: a working day on every weekday the suite runs
    await weeklyOffAfter(h, A.tenantId, A.today);
    B = await seedTestTenant(h, 'P9U');
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
  });
  afterAll(async () => h?.close());

  it('states, create (validation, scope, batch), list filters, phone pull', async () => {
    const states = (await get('/admin/tasks/states', mgr).expect(200)).body.data as {
      code: string;
      category: string;
    }[];
    expect(states.map((s) => s.code)).toEqual(['OPEN', 'ACCEPTED', 'IN_PROGRESS', 'SUBMITTED', 'CLOSED', 'CANCELLED']);
    const base = {
      title: 'Collect dues',
      categoryCode: 'COLLECTION_FOLLOW_UP',
      dueAt: due(),
      customerId: A.customerIds[0],
    };
    const badCat = await send(
      '/admin/tasks',
      { ...base, categoryCode: 'NOPE', assignees: { userIds: [A.userId] } },
      mgr,
    ).expect(400);
    expect(badCat.body.error.details[0]).toMatchObject({ path: 'categoryCode', code: 'OPTION' });
    // a person of another organization is never in scope
    await send('/admin/tasks', { ...base, assignees: { userIds: [B.userId] } }, mgr).expect(400);
    await send('/admin/tasks', { ...base, assignees: {} }, mgr).expect(400);
    const made = (
      await send('/admin/tasks', { ...base, priorityCode: 'HIGH', assignees: { userIds: [A.userId] } }, mgr).expect(200)
    ).body.data as { batchId: string; tasks: Row[] };
    expect(made.tasks).toHaveLength(1);
    expect(made.tasks[0]).toMatchObject({
      status: 'OPEN',
      statusCategory: 'OPEN',
      priorityCode: 'HIGH',
      overdue: false,
    });
    taskId = made.tasks[0]!.id;
    // the manager's team: one task per member, one batch
    const team = (
      await send(
        '/admin/tasks',
        { ...base, title: 'Team survey', categoryCode: 'SURVEY', assignees: { teamId: mgrId } },
        admin,
      ).expect(200)
    ).body.data as { batchId: string; tasks: Row[] };
    expect(team.tasks.map((t) => t.assignee.id)).toContain(A.userId);
    expect(new Set(team.tasks.map((t) => t.batchId)).size).toBe(1);
    const list = (await get(`/admin/tasks?batchId=${team.batchId}`, mgr).expect(200)).body;
    expect(list.pagination.total).toBe(team.tasks.length);
    expect((await get('/admin/tasks?mine=true', mgr).expect(200)).body.data).toEqual([]);
    expect(
      await h.owner.outboxEvent.count({ where: { tenantId: A.tenantId, aggregateType: 'task' } }),
    ).toBeGreaterThanOrEqual(2);
    // Customer 360 lists the customer's tasks the caller may see
    const c360 = (await get(`/admin/customers/${A.customerIds[0]}/360`, mgr).expect(200)).body.data;
    expect(c360.tasks.map((t: { id: string }) => t.id)).toContain(taskId);
    expect((await get(`/admin/customers/${A.customerIds[0]}/360`, adminB).expect(404)).body.error.code).toBe(
      'NOT_FOUND',
    );
    // phone
    const pull = (await get('/mobile/sync/pull?dataset=tasks', field).expect(200)).body.data;
    const rec = (pull.changes as { id: string; record?: Record<string, unknown> }[]).find((c) => c.id === taskId)!;
    expect(rec.record).toMatchObject({
      status: 'OPEN',
      statusLabels: { en: expect.any(String) as string },
      statusCategory: 'OPEN',
      categoryCode: 'COLLECTION_FOLLOW_UP',
      evidenceRule: { photo: false, gps: true },
      customerId: A.customerIds[0],
    });
  });

  it('phone executes: accept, start, submit with category evidence; supervisor return / close; self-approval refused', async () => {
    expect((await act(taskId, 'start')).error!.code).toBe('INVALID_TRANSITION');
    expect((await act(taskId, 'accept')).status).toBe('ACCEPTED');
    expect((await act(taskId, 'start')).status).toBe('ACCEPTED');
    const noGps = await act(taskId, 'submit', { comment: 'Collected' });
    expect(noGps).toMatchObject({
      status: 'REJECTED',
      error: { code: 'EVIDENCE_REQUIRED', details: { missing: ['gps'] } },
    });
    const ok = await act(taskId, 'submit', {
      comment: 'Collected 5000',
      lat: 19.99,
      lng: 73.78,
      evidenceFileIds: [randomUUID()],
    });
    expect(ok.status).toBe('ACCEPTED');
    expect(ok.serverRecord).toMatchObject({ status: 'SUBMITTED', lastComment: 'Collected 5000' });
    // progress note (UPDATE)
    const [upd] = await push([
      syncOp({
        entity: 'task',
        entityId: taskId,
        op: 'UPDATE',
        baseVersion: await version(taskId),
        payload: { progressNote: 'Half paid' },
      }),
    ]);
    expect(upd!.serverRecord).toMatchObject({ progressNote: 'Half paid' });
    // the field user cannot close; the supervisor needs a comment to return
    let d = (await get(`/admin/tasks/${taskId}`, mgr).expect(200)).body.data;
    expect(d.actions.map((a: { action: string }) => a.action).sort()).toEqual(['close', 'escalate', 'return']);
    await send(`/admin/tasks/${taskId}/transitions`, { action: 'return', version: d.version }, mgr).expect(400);
    d = (
      await send(
        `/admin/tasks/${taskId}/transitions`,
        { action: 'return', version: d.version, comment: 'Add receipt' },
        mgr,
      ).expect(200)
    ).body.data;
    expect(d.status).toBe('IN_PROGRESS');
    expect((await act(taskId, 'submit', { comment: 'Receipt added', lat: 19.99, lng: 73.78 })).status).toBe('ACCEPTED');
    d = (await get(`/admin/tasks/${taskId}`, mgr).expect(200)).body.data;
    d = (await send(`/admin/tasks/${taskId}/transitions`, { action: 'close', version: d.version }, mgr).expect(200))
      .body.data;
    expect(d.status).toBe('CLOSED');
    expect(d.history.map((x: { kind: string }) => x.kind)).toEqual(
      expect.arrayContaining(['CREATED', 'TRANSITION', 'PROGRESS']),
    );
    expect(d.attachments).toHaveLength(1);
    // version conflict
    await send(`/admin/tasks/${taskId}/transitions`, { action: 'close', version: 1 }, mgr).expect(409);
    // self-approval: the manager's own submitted task
    const own = (
      await send(
        '/admin/tasks',
        { title: 'Own', categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [mgrId] } },
        admin,
      ).expect(200)
    ).body.data.tasks[0] as Row;
    await h.owner.task.update({ where: { id: own.id }, data: { status: 'SUBMITTED' } });
    const self = await send(
      `/admin/tasks/${own.id}/transitions`,
      { action: 'close', version: own.version },
      mgr,
    ).expect(403);
    expect(self.body.error.details.reason).toBe('SELF_APPROVAL_FORBIDDEN');
  });

  it('edit, comment, cancel, reassign (old assignee gets a tombstone), overdue job', async () => {
    const t = (
      await send(
        '/admin/tasks',
        { title: 'Merch', categoryCode: 'MERCHANDISING', dueAt: due(), assignees: { userIds: [A.userId] } },
        mgr,
      ).expect(200)
    ).body.data.tasks[0] as Row;
    const e = (
      await send(
        `/admin/tasks/${t.id}`,
        { version: t.version, title: 'Merchandising', priorityCode: 'LOW' },
        mgr,
        'patch',
      ).expect(200)
    ).body.data;
    expect(e).toMatchObject({ title: 'Merchandising', priorityCode: 'LOW' });
    const c = (await send(`/admin/tasks/${t.id}/comments`, { body: 'Use the new stand' }, mgr).expect(200)).body.data;
    expect(c.commentCount).toBe(1);
    // reassign to the manager → the field phone gets a tombstone
    const pull0 = (await get('/mobile/sync/pull?dataset=tasks', field).expect(200)).body.data;
    const r = (
      await send(
        `/admin/tasks/${t.id}/reassign`,
        { version: c.version, userId: mgrId, reason: 'On leave' },
        admin,
      ).expect(200)
    ).body.data;
    expect(r.assignee.id).toBe(mgrId);
    const pull1 = (
      await get(`/mobile/sync/pull?dataset=tasks&cursor=${encodeURIComponent(pull0.nextCursor)}`, field).expect(200)
    ).body.data;
    expect((pull1.changes as { id: string; deleted: boolean }[]).find((x) => x.id === t.id)).toMatchObject({
      deleted: true,
    });
    // cancel needs a reason
    await send(`/admin/tasks/${t.id}/transitions`, { action: 'cancel', version: r.version }, admin).expect(400);
    const x = (
      await send(
        `/admin/tasks/${t.id}/transitions`,
        { action: 'cancel', version: r.version, comment: 'Not needed' },
        admin,
      ).expect(200)
    ).body.data;
    expect(x.status).toBe('CANCELLED');
    // overdue: a past-due open task is flagged once, assignee + creator notified
    const late = (
      await send(
        '/admin/tasks',
        { title: 'Late', categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [A.userId] } },
        mgr,
      ).expect(200)
    ).body.data.tasks[0] as Row;
    await h.owner.task.update({ where: { id: late.id }, data: { dueAt: new Date(Date.now() - 3600_000) } });
    const job = h.app.get(FieldMaintenanceJob);
    expect((await job.runTenant(A.tenantId, { only: ['taskOverdue'], day: A.today })).taskOverdue).toBe(1);
    expect((await job.runTenant(A.tenantId, { only: ['taskOverdue'], day: A.today })).taskOverdue).toBe(0);
    const row = (await get(`/admin/tasks?overdue=true`, mgr).expect(200)).body.data as Row[];
    expect(row.map((y) => y.id)).toContain(late.id);
  });

  it('visit follow-up TASK creates a task for the visit owner', async () => {
    const v = A.visitIds[0]!;
    const ver = (await h.owner.visit.findUniqueOrThrow({ where: { id: v } })).version;
    const res = await push([
      syncOp({
        entity: 'visit',
        entityId: v,
        op: 'ACTION',
        action: 'check_in',
        baseVersion: ver,
        payload: { lat: 19.9975, lng: 73.7898 },
      }),
      syncOp({
        entity: 'visit',
        entityId: v,
        op: 'ACTION',
        action: 'complete',
        baseVersion: ver + 1,
        payload: {
          outcome: 'ORDER',
          followUp: { kind: 'TASK', date: addDays(A.today, 2), note: 'Send the price list' },
        },
      }),
    ]);
    expect(res.map((r) => r.status)).toEqual(['ACCEPTED', 'ACCEPTED']);
    const t = await h.owner.task.findFirstOrThrow({ where: { visitId: v } });
    expect(t).toMatchObject({ assigneeUserId: A.userId, customerId: A.customerIds[0], title: 'Send the price list' });
    const d = (await get(`/admin/visits/${v}`, mgr).expect(200)).body.data;
    expect(d.followUps).toEqual([expect.objectContaining({ kind: 'TASK', id: t.id, status: 'OPEN' })]);
  });

  it('weekly generation plans a visit for an open task with a customer (P8-D5)', async () => {
    const cust = A.customerIds.at(-1)!;
    await send(
      '/admin/tasks',
      {
        title: 'Plan me',
        categoryCode: 'SURVEY',
        // end of today (a due time earlier today is refused once the clock passes it)
        dueAt: `${A.today}T23:59:00+05:30`,
        customerId: cust,
        assignees: { userIds: [A.userId] },
      },
      mgr,
    ).expect(200);
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: {
          beat: { approvalRequired: false },
          visit: { requireAttendance: false, photoRequired: false, minDurationMin: 0 },
        },
      },
    });
    const plan = (
      await send(
        '/admin/plans',
        { kind: 'WEEK', date: A.today, ownerUserId: A.userId, title: 'Task week', items: [] },
        mgr,
      ).expect(200)
    ).body.data as { id: string; version: number };
    await send(`/admin/plans/${plan.id}/generate`, { version: plan.version }, mgr).expect(200);
    const item = await h.owner.planItem.findFirst({ where: { planId: plan.id, customerId: cust } });
    expect(item).toMatchObject({ source: 'TASK', itemType: 'VISIT' });
  });

  it('P9-B3 escalate: assignee → manager, manager → their manager, top → NO_ESCALATION_TARGET; history + notification', async () => {
    const adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } })).id;
    const t = (
      (
        await send(
          '/admin/tasks',
          {
            title: 'Stuck dues',
            categoryCode: 'COLLECTION_FOLLOW_UP',
            dueAt: due(),
            assignees: { userIds: [A.userId] },
          },
          mgr,
        ).expect(200)
      ).body.data as { tasks: Row[] }
    ).tasks[0]!;
    // the workflow offers it (data), reason required
    const detail = (await get(`/admin/tasks/${t.id}`, mgr).expect(200)).body.data as { actions: { action: string }[] };
    expect(detail.actions.map((x) => x.action)).toContain('escalate');
    expect(await act(t.id, 'escalate')).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    // 1. the assignee escalates from the phone (state kept) → their manager
    const r1 = await act(t.id, 'escalate', { comment: 'Shop owner refuses' });
    expect(r1.status, JSON.stringify(r1)).toBe('ACCEPTED');
    const after1 = await h.owner.task.findUniqueOrThrow({ where: { id: t.id } });
    expect(after1.status).toBe('OPEN');
    const h1 = await h.owner.taskHistory.findFirstOrThrow({ where: { taskId: t.id, action: 'escalate' } });
    expect(h1.data).toMatchObject({ escalatedTo: mgrId, level: 1 });
    expect(h1.comment).toBe('Shop owner refuses');
    const notes = await h.owner.outboxEvent.findMany({
      where: { tenantId: A.tenantId, aggregateId: t.id, eventType: 'notification.requested' },
    });
    expect(
      notes.some(
        (n) =>
          (n.payload as { templateKey: string; recipients: string[] }).templateKey === 'task.escalated' &&
          (n.payload as { recipients: string[] }).recipients.includes(mgrId),
      ),
    ).toBe(true);
    // 2. the manager escalates further → the admin (next up the assignee's chain, above the manager)
    await send(
      `/admin/tasks/${t.id}/transitions`,
      { action: 'escalate', version: after1.version, comment: 'Needs a call from the top' },
      mgr,
    ).expect(200);
    const h2 = await h.owner.taskHistory.findMany({
      where: { taskId: t.id, action: 'escalate' },
      orderBy: { at: 'asc' },
    });
    expect(h2[1]!.data).toMatchObject({ escalatedTo: adminId, level: 2 });
    // §11.13: the detail history and the phone record expose the escalation facts
    const mgrName = (await h.owner.user.findUniqueOrThrow({ where: { id: mgrId } })).name;
    const adminName = (await h.owner.user.findUniqueOrThrow({ where: { id: adminId } })).name;
    const hist = (
      (await get(`/admin/tasks/${t.id}`, mgr).expect(200)).body.data as {
        history: {
          action: string | null;
          escalatedTo: string | null;
          escalatedToName: string | null;
          level: number | null;
        }[];
      }
    ).history;
    expect(hist.filter((x) => x.action === 'escalate')).toEqual([
      expect.objectContaining({ escalatedTo: mgrId, escalatedToName: mgrName, level: 1 }),
      expect.objectContaining({ escalatedTo: adminId, escalatedToName: adminName, level: 2 }),
    ]);
    expect(hist.find((x) => x.action !== 'escalate')).toMatchObject({
      escalatedTo: null,
      escalatedToName: null,
      level: null,
    });
    const pulled = (await get('/mobile/sync/pull?dataset=tasks', field).expect(200)).body.data as {
      changes: { id: string; record?: Record<string, unknown> }[];
    };
    expect(pulled.changes.find((c) => c.id === t.id)!.record!.escalation).toMatchObject({
      escalatedTo: adminId,
      escalatedToName: adminName,
      level: 2,
      at: expect.any(String) as string,
    });
    // 3. nobody above the admin
    const v = (await h.owner.task.findUniqueOrThrow({ where: { id: t.id } })).version;
    const top = await send(
      `/admin/tasks/${t.id}/transitions`,
      { action: 'escalate', version: v, comment: 'again' },
      admin,
    ).expect(409);
    expect(top.body.error.details).toMatchObject({ reason: 'NO_ESCALATION_TARGET' });
  });

  it('isolation, channel, module off', async () => {
    await get(`/admin/tasks/${taskId}`, adminB).expect(404);
    expect((await get('/admin/tasks', adminB).expect(200)).body.data).toEqual([]);
    await get('/admin/tasks', field).expect(403);
    // another organization's phone cannot act on the task
    const fieldB = await login(h, B.code);
    const [r] = await push(
      [syncOp({ entity: 'task', entityId: taskId, op: 'ACTION', action: 'accept', baseVersion: 1, payload: {} })],
      fieldB,
    );
    expect(r!.error!.code).toBe('NOT_FOUND');
    await h.owner.tenantEntitlementOverride.upsert({
      where: { tenantId_featureKey: { tenantId: B.tenantId, featureKey: 'tasks' } },
      create: { tenantId: B.tenantId, featureKey: 'tasks', enabled: false, reason: 'test' },
      update: { enabled: false },
    });
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const b = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    expect((await get('/admin/tasks', b).expect(403)).body.error.code).toBe('MODULE_NOT_ENABLED');
  });
});
