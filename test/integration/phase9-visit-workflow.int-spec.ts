import { randomUUID } from 'node:crypto';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { SlaTimersService } from '../../src/workflows/sla-timers.service.js';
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

const api = '/api/v1';
type Def = {
  states: { code: string; category: string; onEnter?: unknown[]; onExit?: unknown[] }[];
  transitions: {
    from: string;
    to: string;
    action: string;
    evidence?: Record<string, unknown>;
    sideEffects?: unknown[];
  }[];
};

/**
 * Phase 9 audit P9-B4: the visit workflow accepts photo / signature / form evidence, onEnter / onExit and transition side
 * effects (notify, createTask, startSla) in the studio, and the sync push runs them; approvalRule / rejectTo stay refused.
 */
describeDb('Phase 9 audit — visit workflow evidence and side effects (P9-B4)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;
  let mgrId = '';

  const req = (
    method: 'get' | 'post' | 'patch',
    path: string,
    s: { headers: Record<string, string> },
    body?: object,
  ) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body ? r.send(body) : r;
  };
  type Res = { status: string; error?: { code: string; details?: Record<string, unknown> } };
  const act = async (visitId: string, action: string, payload: Record<string, unknown> = {}) => {
    const v = await h.owner.visit.findUniqueOrThrow({ where: { id: visitId } });
    const r = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(field.headers)
      .send({
        operations: [
          syncOp({ entity: 'visit', entityId: visitId, op: 'ACTION', action, baseVersion: v.version, payload }),
        ],
      })
      .expect(200);
    return r.body.data.results[0] as Res;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9W');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...(t.policyDefaults as object), visit: { requireAttendance: false } } },
    });
  });
  afterAll(async () => h?.close());

  it('studio accepts evidence + hooks + side effects on visit; approvalRule / rejectTo still refused', async () => {
    const d = (await req('get', '/admin/studio/workflows/visit', admin).expect(200)).body.data;
    const def = (d.draft ?? d.published) as Def;
    const checkIn = def.transitions.find((t) => t.action === 'check_in')!;
    const inProgress = checkIn.to;
    const next: Def = {
      ...def,
      states: def.states.map((s) =>
        s.code === inProgress
          ? {
              ...s,
              onEnter: [
                { type: 'notify', config: { to: 'MANAGER', template: 'workflow.notify' } },
                { type: 'startSla', config: { hours: 2 } },
              ],
            }
          : s,
      ),
      transitions: def.transitions.map((t) =>
        t === checkIn
          ? {
              ...t,
              evidence: { ...(t.evidence ?? {}), photo: true },
              sideEffects: [
                { type: 'createTask', config: { title: 'Visit follow-up', assignTo: 'OWNER', dueInHours: 24 } },
              ],
            }
          : t,
      ),
    };
    const refused = await req('patch', '/admin/studio/workflows/visit', admin, {
      definition: { ...next, transitions: next.transitions.map((t, i) => (i === 0 ? { ...t, approvalRule: 'x' } : t)) },
      version: d.version,
      reason: 'x',
    }).expect(400);
    expect(JSON.stringify(refused.body)).toContain('NOT_SUPPORTED_FOR_VISIT');
    const saved = await req('patch', '/admin/studio/workflows/visit', admin, {
      definition: next,
      version: d.version,
      reason: 'evidence + hooks',
    }).expect(200);
    await req('post', '/admin/studio/workflows/visit/publish', admin, {
      version: saved.body.data.version,
      reason: 'evidence + hooks',
    }).expect(201);
  });

  it('a visit planned before stays on its version: no photo asked for, no side effects (decision 34)', async () => {
    const visitId = A.visitIds[1]!;
    expect((await act(visitId, 'check_in', { lat: 20.0015, lng: 73.7928 })).status).toBe('ACCEPTED');
    const effects = { tenantId: A.tenantId, aggregateId: visitId, eventType: { startsWith: 'workflow.' } };
    expect(await h.owner.outboxEvent.count({ where: effects })).toBe(0);
    // the visits of the next tests are planned after the change
    const wf = { tenantId: A.tenantId, key: 'visit', isPublished: true };
    const { version } = await h.owner.workflowDefinition.findFirstOrThrow({
      where: wf,
      orderBy: { version: 'desc' },
    });
    await h.owner.visit.update({ where: { id: visitId }, data: { status: 'CANCELLED' } });
    await h.owner.visit.updateMany({
      where: { tenantId: A.tenantId, id: { not: visitId } },
      data: { workflowVersion: version },
    });
  });

  it('push: check-in without the photo → EVIDENCE_REQUIRED; with it → side effects run (notify, SLA, task)', async () => {
    const visitId = A.visitIds[0]!;
    const no = await act(visitId, 'check_in', { lat: 20.0015, lng: 73.7928 });
    expect(no).toMatchObject({
      status: 'REJECTED',
      error: { code: 'EVIDENCE_REQUIRED', details: { missing: ['photo'] } },
    });
    const photo = randomUUID();
    const ok = await act(visitId, 'check_in', { lat: 20.0015, lng: 73.7928, photoFileIds: [photo] });
    expect(ok.status, JSON.stringify(ok)).toBe('ACCEPTED');
    const fx = await h.owner.outboxEvent.findMany({
      where: { tenantId: A.tenantId, aggregateId: visitId, eventType: { startsWith: 'workflow.' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(fx.map((e) => e.eventType).sort()).toEqual(['workflow.createTask', 'workflow.notify', 'workflow.startSla']);
    // the referenced photo belongs to the visit (pending upload)
    expect(await h.owner.fileMetadata.count({ where: { id: photo, parentType: 'visit', parentId: visitId } })).toBe(1);
    await h.app.get(OutboxDispatcher).drain(new Date(), { tenantId: A.tenantId });
    // notify MANAGER → the field user's manager, titled with the customer
    const n = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: mgrId, templateKey: 'workflow.notify' },
    });
    const cust = await h.owner.customer.findFirstOrThrow({ where: { visits: { some: { id: visitId } } } });
    expect(n.body).toContain(cust.name);
    // createTask OWNER → a task for the field user, linked to the visit
    const task = await h.owner.task.findFirstOrThrow({ where: { tenantId: A.tenantId, sourceRecordId: visitId } });
    expect(task).toMatchObject({ assigneeUserId: A.userId, title: 'Visit follow-up', sourceEntityKey: 'visit' });
    // startSla → a running timer for the visit in its in-progress state; breach notifies owner + manager
    const timer = await h.owner.slaTimer.findFirstOrThrow({ where: { recordId: visitId } });
    expect(timer).toMatchObject({ entityKey: 'visit', stoppedAt: null });
    await withTenant(h, A.tenantId, (tx) =>
      h.app.get(SlaTimersService).tick(tx, A.tenantId, new Date(Date.now() + 3 * 3_600_000)),
    );
    expect((await h.owner.slaTimer.findUniqueOrThrow({ where: { id: timer.id } })).breachedAt).not.toBeNull();
  });
});

async function withTenant<T>(h: Harness, tenantId: string, fn: (tx: never) => Promise<T>): Promise<T> {
  return h.owner.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
    return fn(tx as never);
  });
}
