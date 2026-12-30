import { randomUUID } from 'node:crypto';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { handoverFixture, type HandoverFixture } from '../support/handover.js';
import { createHarness, describeDb, type Harness, login, type Session, syncOp } from '../support/harness.js';

type Transition = { from: string; to: string; action: string; reasonRequired?: boolean };
type Definition = { states: { code: string; category: string }[]; transitions: Transition[] };
type Result = {
  status: string;
  serverVersion?: number;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; details?: Record<string, unknown> };
};
type Change = { id: string; record?: { status: string; statusCategory?: string } };

const POS = { lat: 19.9975, lng: 73.7898 };
/** Older versions of the visit workflow, each one different from the newest in one thing. */
const V = { openRenamed: 81, doneRenamed: 82, actionRenamed: 83, bothRenamed: 84 };
const NEWEST = 100;

/**
 * Visits that run in an older version of the visit workflow (build guide, decision 34; P11-C78): the phone's action, the
 * hand-over, a customer that is deactivated and the planning go by the version of the visit. The newest version asks for
 * a comment on completion, the older ones do not.
 */
describeDb('Phase 11 — visits under an older workflow version', () => {
  let h: Harness;
  let F: HandoverFixture;
  let first: Session;
  let week: string;
  let next = 0;

  const push = async (ops: Record<string, unknown>[]) => {
    const r = await h
      .http()
      .post('/api/v1/mobile/sync/push')
      .set({ ...first.headers, 'Idempotency-Key': randomUUID() })
      .send({ deviceTime: new Date().toISOString(), operations: ops });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.results as Result[];
  };
  const visit = (id: string) => h.owner.visit.findUniqueOrThrow({ where: { id } });
  const act = async (id: string, action: string, payload: object = {}) => {
    const { version: baseVersion } = await visit(id);
    const clientTime = new Date().toISOString();
    return syncOp({ entity: 'visit', entityId: id, op: 'ACTION', action, baseVersion, clientTime, payload });
  };
  const send = async (id: string, action: string, payload: object = {}) =>
    (await push([await act(id, action, payload)]))[0]!;
  /** Planned work of today (`day`: another one) whose visit runs in `version`. */
  const work = async (version: number, status: string, day = F.A.today, owner = F.first, plan = week) => {
    const customerId = F.customers[next++]!;
    const w = await F.work(plan, owner, day, customerId);
    await h.owner.visit.update({ where: { id: w.visitId }, data: { workflowVersion: version, status } });
    return { ...w, customerId };
  };
  const state = async (id: string) => {
    const { status, workflowVersion } = await visit(id);
    return [status, workflowVersion];
  };
  const audit = async (id: string, action: string) =>
    (await h.owner.auditLog.findMany({ where: { entityId: id, action } })).map(
      (a) => (a.metadata as { workflowVersion?: object }).workflowVersion ?? null,
    );

  beforeAll(async () => {
    h = await createHarness();
    F = await handoverFixture(h, 'P11VER', { customers: 40, thisWeek: true });
    const { tenantId } = F;
    await h.owner.tenant.update({
      where: { id: tenantId },
      data: {
        policyDefaults: {
          visit: { requireAttendance: false, minDurationMin: 0, photoRequired: false },
          planning: { maxVisitsPerDay: 60 },
        },
      },
    });
    const now = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'visit', isPublished: true },
    });
    const base = JSON.stringify(now.definition);
    const publish = (version: number, definition: Definition, isPublished = false) =>
      h.owner.workflowDefinition.create({ data: { tenantId, key: 'visit', version, isPublished, definition } });
    const old = (...names: [string, string][]) =>
      JSON.parse(names.reduce((s, [a, b]) => s.replaceAll(`"${a}"`, `"${b}"`), base)) as Definition;
    await publish(V.openRenamed, old(['PLANNED', 'WAITING']));
    await publish(V.doneRenamed, old(['COMPLETED', 'FINISHED']));
    await publish(V.actionRenamed, old(['check_in', 'start']));
    await publish(V.bothRenamed, old(['PLANNED', 'WAITING'], ['check_in', 'start'], ['cancel', 'call_off']));
    const newest = old();
    newest.transitions.find((t) => t.action === 'complete')!.reasonRequired = true;
    await h.owner.workflowDefinition.update({ where: { id: now.id }, data: { isPublished: false } });
    await publish(NEWEST, newest, true);
    week = await F.plan(F.first, 'WEEK', F.mon);
    await F.plan(F.taker, 'WEEK', F.mon);
    first = await login(h, F.A.code);
  });
  afterAll(async () => h.close());

  describe('pending work never disappears', () => {
    it('hand-over: the open visit goes to the new person with its planned work', async () => {
      const w = await work(V.openRenamed, 'WAITING');
      const begun = await work(V.openRenamed, 'IN_PROGRESS');
      const dependents = await F.get(`/employees/${F.first}/dependents`).expect(200);
      expect(JSON.stringify(dependents.body.data)).toContain(`"id":"${w.visitId}"`);
      await F.handOver(F.first, F.taker).expect(200);
      expect((await visit(w.visitId)).userId).toBe(F.taker);
      expect((await visit(begun.visitId)).userId).toBe(F.first);
      const items = await h.owner.planItem.findMany({
        where: { customerId: w.customerId, deletedAt: null },
        select: { userId: true, state: true, visitId: true },
      });
      expect(items).toHaveLength(2);
      expect(items).toContainEqual({ userId: F.first, state: 'REASSIGNED', visitId: null });
      expect(items).toContainEqual({ userId: F.taker, state: 'PLANNED', visitId: w.visitId });
      // to a person without a weekly plan: it waits with a record
      await F.handOver(F.taker, F.third).expect(200);
      expect((await visit(w.visitId)).userId).toBe(F.third);
      const waiting = { fromVisitId: w.visitId, newUserId: F.third, toItemId: null, closedAt: null };
      expect(await h.owner.carryForwardRecord.count({ where: waiting })).toBe(1);
      await h.owner.visit.update({ where: { id: begun.visitId }, data: { deletedAt: new Date() } });
    });

    it('customer deactivated: counted, and cancelled as the own version, or else the newest one, says', async () => {
      for (const [version, status, to] of [
        [V.openRenamed, 'WAITING', V.openRenamed],
        [V.bothRenamed, 'WAITING', NEWEST],
      ] as const) {
        const w = await work(version, status);
        const url = `/customers/${w.customerId}/deactivate`;
        const preview = await F.post(`${url}/preview`, {}).expect(200);
        expect(preview.body.data).toMatchObject({ futureVisits: 1, cancellableVisits: 1, keptVisits: 0 });
        const { version: v } = await h.owner.customer.findUniqueOrThrow({ where: { id: w.customerId } });
        await F.post(url, { version: v, reason: 'closed' }).expect(200);
        expect(await state(w.visitId)).toEqual(['CANCELLED', to]);
      }
    });

    it('planned work removed or cancelled: its open visit ends, one that has begun stays', async () => {
      const open = await work(V.openRenamed, 'WAITING');
      const begun = await work(V.openRenamed, 'IN_PROGRESS');
      await h.owner.visit.update({ where: { id: begun.visitId }, data: { checkInAt: new Date() } });
      const ids = { in: [open.itemId, begun.itemId] };
      await h.owner.planItem.updateMany({ where: { id: ids }, data: { deletedAt: new Date() } });
      const plans = h.app.get(PlanGenerationService);
      await h.app.get(PrismaService).withTenant(F.tenantId, (tx) => plans.cancelVisitsOfRemoved(tx, week, null));
      expect(await state(open.visitId)).toEqual(['CANCELLED', V.openRenamed]);
      expect(await state(begun.visitId)).toEqual(['IN_PROGRESS', V.openRenamed]);
    });

    it('a plan is published: the visit that exists already is taken, no second one is made', async () => {
      const w = await work(V.openRenamed, 'WAITING');
      await h.owner.planItem.update({ where: { id: w.itemId }, data: { visitId: null } });
      await h.owner.visit.update({ where: { id: w.visitId }, data: { planItemId: null } });
      const plans = h.app.get(PlanGenerationService);
      await h.app
        .get(PrismaService)
        .withTenant(F.tenantId, (tx) => plans.createVisitsFor(tx, F.tenantId, [week], null));
      expect((await h.owner.planItem.findUniqueOrThrow({ where: { id: w.itemId } })).visitId).toBe(w.visitId);
      expect(await h.owner.visit.count({ where: { customerId: w.customerId } })).toBe(1);
    });
  });

  it('afterwards the state of every visit is one of its version', async () => {
    const stray = await h.owner.$queryRaw<object[]>`
      SELECT v.id, v.status, v.workflow_version FROM visits v WHERE v.tenant_id = ${F.tenantId}::uuid AND NOT EXISTS (
        SELECT 1 FROM workflow_definitions w, jsonb_array_elements(w.definition -> 'states') s
         WHERE w.tenant_id = v.tenant_id AND w.key = 'visit' AND w.version = v.workflow_version
           AND s ->> 'code' = v.status)`;
    expect(stray).toEqual([]);
  });
});
