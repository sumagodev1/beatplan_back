import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';
import { ExceptionsService } from '../../src/planning/exceptions.service.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { handoverFixture, type HandoverFixture, shift } from '../support/handover.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  syncOp,
} from '../support/harness.js';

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

  describe('an action of the phone', () => {
    it('renamed done code: the state of the own version, and nothing only the newest one asks for', async () => {
      const w = await work(V.doneRenamed, 'PLANNED');
      expect(await send(w.visitId, 'check_in', { ...POS, status: 'IN_PROGRESS' })).toMatchObject({
        status: 'ACCEPTED',
      });
      // the phone names the state as its newest version calls it
      const r = await send(w.visitId, 'complete', { outcome: 'ORDER', status: 'COMPLETED' });
      expect(r).toMatchObject({ status: 'ACCEPTED', serverRecord: { status: 'FINISHED', statusCategory: 'DONE' } });
      expect(await state(w.visitId)).toEqual(['FINISHED', V.doneRenamed]);
      expect((await visit(w.visitId)).completedAt).not.toBeNull();
      expect((await h.owner.planItem.findUniqueOrThrow({ where: { id: w.itemId } })).state).toBe('EXECUTED');
      expect(await audit(w.visitId, 'visit.complete')).toEqual([null]);
      const pull = await h
        .http()
        .get('/api/v1/mobile/sync/pull')
        .query({ dataset: 'visits' })
        .set(first.headers)
        .expect(200);
      const { record } = (pull.body.data.changes as Change[]).find((c) => c.id === w.visitId)!;
      expect(record).toMatchObject({ status: 'FINISHED', statusCategory: 'DONE', workflowVersion: V.doneRenamed });
    });

    it('renamed open code: the visit can be worked on', async () => {
      const w = await work(V.openRenamed, 'WAITING');
      expect(await send(w.visitId, 'check_in', POS)).toMatchObject({ status: 'ACCEPTED' });
      expect(await state(w.visitId)).toEqual(['IN_PROGRESS', V.openRenamed]);
    });

    it('renamed action: by the newest version, which the visit then runs in; the audit says so', async () => {
      const w = await work(V.actionRenamed, 'PLANNED');
      expect(await send(w.visitId, 'check_in', POS)).toMatchObject({ status: 'ACCEPTED' });
      expect(await state(w.visitId)).toEqual(['IN_PROGRESS', NEWEST]);
      expect(await audit(w.visitId, 'visit.check_in')).toEqual([{ from: V.actionRenamed, to: NEWEST }]);
      // from now on with the evidence of that version
      expect(await send(w.visitId, 'complete', { outcome: 'ORDER' })).toMatchObject({
        ...{ status: 'REJECTED', error: { code: 'EVIDENCE_REQUIRED', details: { missing: ['comment'] } } },
      });
      expect(await send(w.visitId, 'complete', { outcome: 'ORDER', comment: 'Done' })).toMatchObject({
        status: 'ACCEPTED',
      });
      expect(await state(w.visitId)).toEqual(['COMPLETED', NEWEST]);
    });

    it('renamed state and action: from the open states of the newest version, which all do the same', async () => {
      const w = await work(V.bothRenamed, 'WAITING');
      expect(await send(w.visitId, 'check_in', POS)).toMatchObject({ status: 'ACCEPTED' });
      expect(await state(w.visitId)).toEqual(['IN_PROGRESS', NEWEST]);
    });

    it('an action only the older version has', async () => {
      const w = await work(V.actionRenamed, 'PLANNED');
      expect(await send(w.visitId, 'start', POS)).toMatchObject({ status: 'ACCEPTED' });
      expect(await state(w.visitId)).toEqual(['IN_PROGRESS', V.actionRenamed]);
    });

    it('neither version has the action, or the state it names: refused, nothing changed', async () => {
      const w = await work(V.openRenamed, 'WAITING');
      const before = await visit(w.visitId);
      for (const op of [
        await act(w.visitId, 'complete', { outcome: 'ORDER' }),
        await act(w.visitId, 'check_in', { ...POS, status: 'COMPLETED' }),
      ])
        expect((await push([op]))[0]).toMatchObject({ status: 'REJECTED', error: { code: 'INVALID_TRANSITION' } });
      expect(await visit(w.visitId)).toEqual(before);
    });

    it('the same operation again: answered, not done twice', async () => {
      const w = await work(V.actionRenamed, 'PLANNED');
      const op = await act(w.visitId, 'check_in', POS);
      expect((await push([op]))[0]).toMatchObject({ status: 'ACCEPTED' });
      const after = await visit(w.visitId);
      expect((await push([op]))[0]).toMatchObject({ status: 'DUPLICATE_ALREADY_PROCESSED' });
      expect(await visit(w.visitId)).toEqual(after);
      expect(await audit(w.visitId, 'visit.check_in')).toHaveLength(1);
    });
  });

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

  describe('the older versions in the start-up data', () => {
    type Older = { version: number; definition: Definition };
    type Boot = { workflowVersions: object; workflows: { visit: Definition }; olderWorkflows: { visit: Older[] } };
    const boot = async (s: Session) =>
      (await h.http().get('/api/v1/mobile/bootstrap').set(s.headers).expect(200)).body.data as Boot;
    const versions = async (s: Session) => (await boot(s)).olderWorkflows.visit.map((w) => w.version);
    /** Of each code that the newest version does not know, the last version that has it: WAITING and FINISHED */
    const NAMES = [V.bothRenamed, V.doneRenamed];

    it('the versions of the own unfinished visits, whose actions the phone needs', async () => {
      const today = { tenantId: F.tenantId, userId: { in: [F.first, F.taker, F.third] } };
      await h.owner.visit.updateMany({ where: today, data: { deletedAt: new Date() } });
      await work(NEWEST, 'PLANNED');
      expect(await versions(first)).toEqual(NAMES);
      const open = await work(V.openRenamed, 'WAITING');
      await work(V.actionRenamed, 'IN_PROGRESS');
      const b = await boot(first);
      expect(b.workflowVersions).toEqual({ visit: NEWEST });
      expect(b.olderWorkflows.visit.map((w) => w.version)).toEqual([
        ...[V.bothRenamed, V.actionRenamed, V.doneRenamed, V.openRenamed],
      ]);
      const { definition } = b.olderWorkflows.visit[3]!;
      expect(definition.states.map((x) => x.code)).toContain('WAITING');
      expect(definition.transitions).toContainEqual(expect.objectContaining({ from: 'WAITING', action: 'check_in' }));
      // handed over: the new person's phone needs it now
      const taker = await login(h, F.A.code, F.mobiles.taker);
      expect(await versions(taker)).toEqual(NAMES);
      await F.handOver(F.first, F.taker).expect(200);
      expect((await visit(open.visitId)).userId).toBe(F.taker);
      expect(await versions(taker)).toEqual([...NAMES, V.openRenamed]);
      expect(await versions(first)).toEqual([V.bothRenamed, V.actionRenamed, V.doneRenamed]);
    });

    // finding F4 of the emulator round of build 12: the phone looks a code up in the newest version, then in the older ones
    it('a manager reads the name of every state in the day of a team member', async () => {
      const manager = await login(h, F.A.code, '9876543211');
      const plan = await F.plan(F.third, 'WEEK', shift(F.mon, -7));
      const day = shift(F.mon, -6);
      const old = [
        await work(V.doneRenamed, 'FINISHED', day, F.third, plan),
        await work(V.openRenamed, 'WAITING', day, F.third, plan),
        await work(V.actionRenamed, 'COMPLETED', day, F.third, plan),
      ];
      const r = await h
        .http()
        .get(`/api/v1/mobile/team/members/${F.third}/day`)
        .query({ date: day })
        .set(manager.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const visits = r.body.data.visits as { visitId: string; statusCode: string }[];
      expect(visits.map((v) => v.visitId).sort()).toEqual(old.map((w) => w.visitId).sort());
      const b = await boot(manager);
      const named = (code: string) =>
        [b.workflows.visit, ...b.olderWorkflows.visit.map((w) => w.definition)]
          .flatMap((d) => d.states as { code: string; category: string; labels: Record<string, string> }[])
          .find((x) => x.code === code);
      const base = (code: string) => b.workflows.visit.states.find((x) => x.code === code);
      expect(Object.fromEntries(visits.map((v) => [v.statusCode, named(v.statusCode)]))).toEqual({
        // the words of the organization in its languages, as they were in that version
        FINISHED: { ...base('COMPLETED'), code: 'FINISHED' },
        WAITING: { ...base('PLANNED'), code: 'WAITING' },
        COMPLETED: base('COMPLETED'),
      });
      expect(Object.keys(named('FINISHED')!.labels).sort()).toEqual(['en', 'hi', 'mr']);
    });

    it('another organization gets none of them', async () => {
      const other = await seedTestTenant(h, 'P11VEX');
      expect(await versions(await login(h, other.code))).toEqual([]);
    });

    it('a version without a state of its own is left out, and the number is limited', async () => {
      const many = Array.from({ length: 12 }, (_, i) => 20 + i);
      const { definition } = await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId: F.tenantId, key: 'visit', version: NEWEST },
      });
      const text = JSON.stringify(definition);
      // after them one that renames nothing
      const rows = [...many.map((version) => [version, `DONE_${version}`] as const), [40, 'COMPLETED'] as const];
      await h.owner.workflowDefinition.createMany({
        data: rows.map(([version, code]) => ({
          ...{ tenantId: F.tenantId, key: 'visit', version, isPublished: false },
          definition: JSON.parse(text.replaceAll('"COMPLETED"', `"${code}"`)) as object,
        })),
      });
      try {
        const own = { tenantId: F.tenantId, userId: F.third };
        await h.owner.visit.updateMany({ where: own, data: { deletedAt: new Date() } });
        const third = await login(h, F.A.code, F.mobiles.third);
        const all = await versions(third);
        expect(all).toEqual([...NAMES, ...[...many].reverse().slice(0, 8)]);
        // work under way is never cut off
        await work(20, 'PLANNED', F.A.today, F.third);
        expect(await versions(third)).toEqual([...all, 20]);
      } finally {
        await h.owner.visit.updateMany({
          where: { tenantId: F.tenantId, workflowVersion: 20 },
          data: { workflowVersion: NEWEST },
        });
        await h.owner.workflowDefinition.deleteMany({
          where: { tenantId: F.tenantId, key: 'visit', version: { in: rows.map(([version]) => version) } },
        });
      }
    });
  });

  it('the web gets the states that only an older version knows, while a visit has them', async () => {
    type State = { code: string; category: string; labels: object; initial: boolean };
    const states = async () => (await F.get('/visits/states').expect(200)).body.data as State[];
    const newest = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: F.tenantId, key: 'visit', version: NEWEST },
    });
    const codes = (newest.definition as Definition).states.map((x) => x.code);
    await h.owner.visit.updateMany({ where: { tenantId: F.tenantId }, data: { deletedAt: new Date() } });
    expect((await states()).map((x) => x.code)).toEqual(codes);
    // two versions with the same old code: once; FINISHED has no visit
    await work(V.openRenamed, 'WAITING');
    await work(V.bothRenamed, 'WAITING');
    const all = await states();
    expect(all.map((x) => x.code)).toEqual([...codes, 'WAITING']);
    const planned = all.find((x) => x.code === 'PLANNED')!;
    expect(all.at(-1)).toEqual({ ...planned, code: 'WAITING', initial: false });
  });

  it('waiting work whose visit has a state no version knows is held back, and the log names the visit', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const w = await work(V.openRenamed, 'WAITING');
      await F.handOver(F.first, F.third).expect(200);
      const record = await h.owner.carryForwardRecord.findFirstOrThrow({
        where: { fromVisitId: w.visitId, toItemId: null, closedAt: null },
      });
      const service = h.app.get<unknown>(ExceptionsService) as {
        notBegun(tx: unknown, recs: object[]): Promise<object[]>;
        lockWaiting(tx: unknown, id: string): Promise<{ begun: boolean }>;
      };
      const ask = () =>
        h.app.get(PrismaService).withTenant(F.tenantId, async (tx) => {
          const planned = await service.notBegun(tx, [record]);
          return [planned.length, (await service.lockWaiting(tx, record.id)).begun];
        });
      const said = () =>
        warn.mock.calls.map((c) => String(c[0])).filter((x) => x.includes('waiting work is held back'));
      expect(await ask()).toEqual([1, false]);
      expect(said()).toEqual([]);
      await h.owner.visit.update({ where: { id: w.visitId }, data: { status: 'NOBODY_KNOWS' } });
      expect(await ask()).toEqual([0, true]);
      expect(said()).toHaveLength(2);
      for (const x of said()) expect(x).toContain(w.visitId);
      await h.owner.visit.update({ where: { id: w.visitId }, data: { status: 'WAITING' } });
    } finally {
      warn.mockRestore();
    }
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
