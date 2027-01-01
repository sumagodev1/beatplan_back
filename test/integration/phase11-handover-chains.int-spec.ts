import { randomUUID } from 'node:crypto';
import { ExceptionsService } from '../../src/planning/exceptions.service.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { day, type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, describeDb, type Harness, login, syncOp, webLogin } from '../support/harness.js';

type Definition = {
  states: { code: string; category: string }[];
  transitions: { from: string; to: string; action: string }[];
};

/**
 * Review of 35d5218 (M1–M4): one piece of planned work stays one visit when a hand-over meets something else that is
 * open on it — a visit done before its week is planned, a move waiting for approval, an absence, a closing week.
 */
describeDb('Phase 11 — P11-C48 review 2: hand-over chains', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const inTenant = <X>(f: HandoverFixture, fn: (tx: Tx) => Promise<X>) =>
    h.app.get(PrismaService).withTenant(f.tenantId, fn, { timeoutMs: 60_000 });
  const gen = () => h.app.get(PlanGenerationService);
  const absorb = (f: HandoverFixture) => inTenant(f, (tx) => gen().absorbWaitingIn(tx, f.tenantId, null, null, null));
  const generateDay = (f: HandoverFixture, u: string, d: string) =>
    inTenant(f, (tx) => gen().generateDailyIn(tx, f.tenantId, d, [u], null));
  const publishDay = (f: HandoverFixture, u: string, d: string) =>
    inTenant(f, (tx) => gen().publishDailyIn(tx, f.tenantId, d, { ownerIds: [u] }, null));
  const closeWeek = (f: HandoverFixture, first?: (tx: Tx) => Promise<unknown>) =>
    inTenant(f, async (tx) => {
      await first?.(tx);
      const exs = h.app.get(ExceptionsService);
      await exs.flagPendingBulk(tx, f.tenantId, f.mon, shift(f.mon, 6));
      return exs.carryForwardBulk(tx, f.tenantId, f.mon, shift(f.mon, 6), null, 7, f.A.today);
    });
  const names = (f: HandoverFixture) => (id: string) =>
    id === f.first ? 'first' : id === f.taker ? 'taker' : id === f.third ? 'third' : 'other';
  /** visits as "person status", oldest first */
  const visits = async (f: HandoverFixture) =>
    (
      await h.owner.visit.findMany({
        where: { tenantId: f.tenantId, deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
    ).map((v) => `${names(f)(v.userId)} ${v.status}`);
  const states = async (f: HandoverFixture, userId: string) =>
    (
      await h.owner.planItem.findMany({
        where: { tenantId: f.tenantId, userId, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      })
    ).map((i) => i.state);
  const records = async (f: HandoverFixture) =>
    (await h.owner.carryForwardRecord.findMany({ where: { tenantId: f.tenantId }, orderBy: { createdAt: 'asc' } })).map(
      (r) =>
        `${r.decision} ${names(f)(r.newUserId)} ${r.closedAt ? 'closed' : r.toItemId ? 'planned' : 'waits'}${
          r.supersededById ? ' continued' : ''
        }`,
    );
  const exceptions = (f: HandoverFixture) =>
    h.owner.exceptionEvent.findMany({ where: { tenantId: f.tenantId }, orderBy: { createdAt: 'asc' } });
  const lastAction = (exceptionId: string) =>
    h.owner.exceptionAction.findFirstOrThrow({
      where: { exceptionId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  const act = async (f: HandoverFixture, body: object, id?: string) => {
    const e = await h.owner.exceptionEvent.findFirstOrThrow({
      where: { tenantId: f.tenantId, ...(id ? { id } : { status: 'OPEN' }) },
    });
    return f.post(`/exceptions/${e.id}/actions`, { version: e.version, ...body });
  };
  const absent = (f: HandoverFixture, userId: string, d: string) =>
    f.post('/replanning-events', { userId, fromDate: d, toDate: d, reason: 'Ill' }).expect(200);
  const definition = async (f: HandoverFixture) =>
    (
      await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId: f.tenantId, key: 'visit', isPublished: true },
      })
    ).definition as Definition;
  const phone = async (f: HandoverFixture) => {
    const s = await login(h, f.A.code, f.mobiles.taker);
    await h
      .http()
      .post('/api/v1/mobile/me/location-disclosure')
      .set(s.headers)
      .send({ textVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION, accepted: true });
    const outcome = (
      await h.owner.masterValue.findFirstOrThrow({ where: { tenantId: f.tenantId, list: { key: 'visit_outcome' } } })
    ).code;
    return async (visitId: string, action: string, payload: object = {}) => {
      const v = await h.owner.visit.findUniqueOrThrow({ where: { id: visitId } });
      const t = (await definition(f)).transitions.find((x) => x.from === v.status && x.action === action)!;
      const extra = t.action === 'complete' ? { outcome, notes: 'order taken' } : {};
      const r = await h
        .http()
        .post('/api/v1/mobile/sync/push')
        .set(s.headers)
        .send({
          operations: [
            syncOp({
              entity: 'visit',
              entityId: visitId,
              op: 'ACTION',
              action,
              baseVersion: v.version,
              payload: { lat: 18.5, lng: 73.8, ...extra, ...payload },
            }),
          ],
        });
      const [res] = r.body.data.results as { status: string; error?: unknown }[];
      expect(res!.status, JSON.stringify(res!.error)).toBe('ACCEPTED');
    };
  };
  /** first's visit of today, handed over to the taker who has no weekly plan: the work waits */
  const waitingWork = async (code: string) => {
    const f = await handoverFixture(h, code, { thisWeek: true });
    const today = f.A.today;
    const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, today, f.customers[0]!);
    await f.handOver(f.first, f.taker).expect(200);
    expect(await records(f)).toEqual(['REASSIGN taker waits']);
    return { f, today, w };
  };
  const planAndPublish = async (f: HandoverFixture, d: string) => {
    await f.plan(f.taker, 'WEEK', f.mon);
    await absorb(f);
    await generateDay(f, f.taker, d);
    await publishDay(f, f.taker, d);
  };

  describe('M1 the visit is done before the week of the new person is planned', () => {
    it('completed: the record is closed, no second visit, the work counts for the person who did it', async () => {
      const { f, today, w } = await waitingWork('HCM1A');
      const push = await phone(f);
      await push(w.visitId, 'check_in');
      await push(w.visitId, 'complete');
      expect(await records(f)).toEqual(['REASSIGN taker closed']);
      await planAndPublish(f, today);
      expect(await visits(f)).toEqual(['taker COMPLETED']);
      expect(await states(f, f.first)).toEqual(['REASSIGNED']);
      expect(await states(f, f.taker)).toEqual([]);
      await f.facts();
      const fact = (userId: string) =>
        h.owner.kpiDailyFact.findFirstOrThrow({
          where: { tenantId: f.tenantId, userId, date: day(today), edition: 'LIVE' },
        });
      expect(await fact(f.taker)).toMatchObject({ completedVisits: 1, plannedVisits: 0 });
      expect(await fact(f.first)).toMatchObject({ completedVisits: 0, reassignedVisits: 1, missedVisits: 0 });
      const audit = await h.owner.auditLog.findFirst({
        where: { tenantId: f.tenantId, action: 'planning.waiting_work_closed' },
      });
      expect(audit).toMatchObject({ reason: 'VISIT_COMPLETED' });
    });

    it('begun when the week is planned: it stays that visit, its completion closes the record', async () => {
      const { f, today, w } = await waitingWork('HCM1B');
      const push = await phone(f);
      await push(w.visitId, 'check_in');
      await planAndPublish(f, today);
      expect(await visits(f)).toEqual(['taker IN_PROGRESS']);
      expect(await records(f)).toEqual(['REASSIGN taker waits']);
      await push(w.visitId, 'complete');
      await planAndPublishAgain(f, today);
      expect(await visits(f)).toEqual(['taker COMPLETED']);
      expect(await records(f)).toEqual(['REASSIGN taker closed']);
    });
    const planAndPublishAgain = async (f: HandoverFixture, d: string) => {
      await absorb(f);
      await generateDay(f, f.taker, d);
      await publishDay(f, f.taker, d);
    };

    it('missed: an exception of the new person that can be reassigned, not planned twice', async () => {
      const { f, today, w } = await waitingWork('HCM1C');
      await (
        await phone(f)
      )(w.visitId, 'mark_missed', { missedReason: await missedReason(f), notes: 'closed' });
      const [e] = await exceptions(f);
      expect(e).toMatchObject({
        kind: 'MISSED',
        status: 'OPEN',
        userId: f.taker,
        visitId: w.visitId,
        planItemId: null,
      });
      expect(await records(f)).toEqual(['REASSIGN taker closed']);
      expect(await states(f, f.first)).toEqual(['REASSIGNED']);
      const detail = await f.get(`/exceptions/${e!.id}`).expect(200);
      expect((detail.body.data.availableActions as { action: string }[]).map((a) => a.action)).toEqual(
        expect.arrayContaining(['REASSIGN', 'CARRY_FORWARD', 'CANCEL']),
      );
      expect(detail.body.data.chain).toHaveLength(1);
      await planAndPublish(f, today);
      expect(await visits(f)).toEqual(['taker MISSED']);
      await f.plan(f.third, 'WEEK', f.mon);
      await f.plan(f.third, 'DAY', today);
      expect((await act(f, { action: 'REASSIGN', userId: f.third, date: today, reason: 'Help' })).status).toBe(200);
      expect(await visits(f)).toEqual(['taker MISSED', 'third PLANNED']);
      expect(await records(f)).toEqual(['REASSIGN taker closed continued', 'REASSIGN third planned']);
      expect(await states(f, f.first)).toEqual(['REASSIGNED']);
      // decided once: nothing is left to act on
      expect((await act(f, { action: 'CANCEL', reason: 'No' }, e!.id)).status).toBe(409);
    });

    it('missed and the week closes: carried forward once, for the new person', async () => {
      const { f, today, w } = await waitingWork('HCM1D');
      await (
        await phone(f)
      )(w.visitId, 'mark_missed', { missedReason: await missedReason(f), notes: 'closed' });
      expect(await closeWeek(f)).toMatchObject({ carried: 1, kept: 0 });
      expect(await closeWeek(f)).toMatchObject({ carried: 0, kept: 0 });
      expect(await records(f)).toEqual(['REASSIGN taker closed continued', 'CARRY_FORWARD taker waits']);
      expect(await states(f, f.first)).toEqual(['REASSIGNED']);
      await f.facts();
      expect(
        await h.owner.kpiDailyFact.findFirstOrThrow({
          where: { tenantId: f.tenantId, userId: f.first, date: day(today), edition: 'LIVE' },
        }),
      ).toMatchObject({ missedVisits: 0, carryForwardCount: 0, reassignedVisits: 1 });
    });

    it('cancelled by somebody entitled to: the record is closed, nothing is planned or raised', async () => {
      const { f, today, w } = await waitingWork('HCM1E');
      await (
        await phone(f)
      )(w.visitId, 'cancel', { notes: 'Customer asked' });
      expect(await records(f)).toEqual(['REASSIGN taker closed']);
      expect(await exceptions(f)).toEqual([]);
      await planAndPublish(f, today);
      expect(await visits(f)).toEqual(['taker CANCELLED']);
      expect(
        await h.owner.auditLog.findFirst({ where: { tenantId: f.tenantId, action: 'planning.waiting_work_closed' } }),
      ).toMatchObject({ reason: 'VISIT_CANCELLED', after: expect.objectContaining({ remark: 'Customer asked' }) });
    });

    it('the customer is deactivated: the record ends with the visit', async () => {
      const { f } = await waitingWork('HCM1F');
      const c = await h.owner.customer.findUniqueOrThrow({ where: { id: f.customers[0]! } });
      const r = await f.post(`/customers/${c.id}/deactivate`, { version: c.version, reason: 'Closed' });
      expect(r.status, JSON.stringify(r.body.error)).toBe(200);
      expect(await visits(f)).toEqual(['taker CANCELLED']);
      expect(await records(f)).toEqual(['REASSIGN taker closed']);
    });
    const missedReason = async (f: HandoverFixture) =>
      (
        await h.owner.masterValue.findFirstOrThrow({
          where: { tenantId: f.tenantId, list: { key: 'missed_reason' }, active: true },
        })
      ).code;
  });

  describe('M2 a move waits for approval, the visit is handed over', () => {
    const withRule = async (code: string, takerHasPlan: boolean) => {
      const f = await handoverFixture(h, code);
      const manager = await h.owner.user.findFirstOrThrow({ where: { tenantId: f.tenantId, id: f.A.managerId } });
      const definition = {
        triggerActions: ['reassign', 'carry_forward'],
        steps: [{ route: { type: 'USERS', userIds: [manager.id] }, mode: 'ANY', slaHours: 2 }],
      };
      const labels = { en: 'R', hi: 'R', mr: 'R' };
      await f.post('/studio/approval-rules', {
        key: 'mv',
        labels,
        entityKey: 'carry_forward',
        definition,
        reason: 't',
      });
      expect((await f.post('/studio/approval-rules/mv/publish', { version: 1, reason: 'go' })).status).toBeLessThan(
        300,
      );
      const d = shift(f.mon, 1);
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      const w = await f.work(mine, f.first, d, f.customers[0]!);
      await f.plan(f.third, 'WEEK', f.mon);
      await f.plan(f.third, 'DAY', d);
      if (takerHasPlan) await f.plan(f.taker, 'WEEK', f.mon);
      const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id: mine } });
      const move = { version, itemIds: [w.itemId], action: 'REASSIGN', userId: f.third, reason: 'Help' };
      expect((await f.post(`/plans/${mine}/items/move`, move)).status).toBeLessThan(300);
      const [e] = await exceptions(f);
      expect(e!.approvalRequestId).toBeTruthy();
      return { f, d, w, e: e!, request: e!.approvalRequestId! };
    };
    const approve = async (f: HandoverFixture, id: string) => {
      const web = await webLogin(h, f.A.code, '9876543211');
      const path = `/api/v1/approvals/requests/${id}`;
      const { version } = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id } });
      return h
        .http()
        .post(`${path}/actions`)
        .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
        .send({ action: 'APPROVE', operationId: randomUUID(), version });
    };

    it.each([
      ['with a weekly plan', 'HCM2A', true],
      ['without a weekly plan', 'HCM2B', false],
    ])('the new person %s: the approval is withdrawn, the work stays one visit', async (_n, code, hasPlan) => {
      const { f, d, w, e, request } = await withRule(code, hasPlan);
      await f.handOver(f.first, f.taker).expect(200);
      expect(await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: request } })).toMatchObject({
        status: 'CANCELLED',
      });
      // the requester is told; the reason typed for the hand-over stays with the office (P11-C65)
      const told = await h.owner.outboxEvent.findFirst({
        where: { tenantId: f.tenantId, eventType: 'approval.decided', aggregateId: request },
      });
      expect(told?.payload).toMatchObject({ status: 'CANCELLED', comment: null });
      expect((await exceptions(f))[0]).toMatchObject({
        status: 'CLOSED',
        approvalRequestId: null,
        pendingAction: null,
      });
      expect(await lastAction(e.id)).toMatchObject({
        action: 'CLOSE',
        reason: 'HANDED_OVER',
        newUserId: f.taker,
        newVisitId: w.visitId,
      });
      const late = await approve(f, request);
      expect([late.status, late.body.error?.details?.reason]).toEqual([409, 'ALREADY_DECIDED']);
      if (!hasPlan) {
        await f.plan(f.taker, 'WEEK', f.mon);
        await absorb(f);
      }
      await generateDay(f, f.taker, d);
      await publishDay(f, f.taker, d);
      expect(await visits(f)).toEqual(['taker PLANNED']);
    });

    it('approved at the same moment as the hand-over: one of the two wins, one open visit, never a deadlock', async () => {
      const wait = (ms: number) => new Promise((z) => setTimeout(z, ms));
      for (const [i, code] of ['HCM2D', 'HCM2E', 'HCM2F', 'HCM2G', 'HCM2J', 'HCM2K', 'HCM2L', 'HCM2M'].entries()) {
        const { f, request } = await withRule(code, true);
        // signed in before, so that the two really meet
        const web = await webLogin(h, f.A.code, '9876543211');
        const { version } = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: request } });
        const [ok, moved] = await Promise.all([
          wait(i % 4 === 0 ? 10 : 0).then(() =>
            h
              .http()
              .post(`/api/v1/approvals/requests/${request}/actions`)
              .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
              .send({ action: 'APPROVE', operationId: randomUUID(), version }),
          ),
          wait(i % 4 === 1 ? 10 : i % 4 === 2 ? 20 : 0).then(() => f.handOver(f.first, f.taker)),
        ]);
        // the hand-over takes whatever is there; the approval can come too late (409), and then says so
        expect(moved.status, JSON.stringify(moved.body.error)).toBe(200);
        if (ok.status !== 201)
          expect([ok.status, ok.body.error.code, ok.body.error.details?.reason]).toEqual([
            409,
            'CONFLICT',
            'ALREADY_DECIDED',
          ]);
        const open = (await visits(f)).filter((v) => v.endsWith(' PLANNED'));
        expect(open).toEqual([ok.status === 201 ? 'third PLANNED' : 'taker PLANNED']);
        expect((await exceptions(f)).map((e) => e.status)).toEqual([ok.status === 201 ? 'ACTIONED' : 'CLOSED']);
      }
    });

    it('decisions on an absence and moves out of the plan at the same moment as the hand-over: no deadlock', async () => {
      const f = await handoverFixture(h, 'HCM2N', { customers: 24 });
      const [d1, d2] = [shift(f.mon, 1), shift(f.mon, 2)];
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      const later: string[] = [];
      for (let k = 0; k < 10; k++) await f.work(mine, f.first, d1, f.customers[k]!);
      for (let k = 10; k < 20; k++) later.push((await f.work(mine, f.first, d2, f.customers[k]!)).itemId);
      for (const u of [f.taker, f.third]) await f.plan(u, 'WEEK', f.mon);
      const absent = await f.post('/replanning-events', {
        userId: f.first,
        fromDate: d1,
        toDate: d1,
        reason: 'Ill',
      });
      expect(absent.status).toBeLessThan(300);
      const open = await h.owner.exceptionEvent.findMany({ where: { tenantId: f.tenantId, status: 'OPEN' }, take: 5 });
      expect(open).toHaveLength(5);
      const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id: mine } });
      const wait = (ms: number) => new Promise((z) => setTimeout(z, ms));
      const [moved, ...others] = await Promise.all([
        f.handOver(f.first, f.taker),
        // against the order of the ids
        f.post(`/plans/${mine}/items/move`, {
          version,
          itemIds: [...later].reverse().slice(0, 6),
          action: 'REASSIGN',
          userId: f.third,
          reason: 'Help',
        }),
        ...open.map((x, k) =>
          wait(15 * k).then(() =>
            f.post(`/exceptions/${x.id}/actions`, {
              version: x.version,
              action: 'REASSIGN',
              userId: f.third,
              date: d1,
              reason: 'Help',
            }),
          ),
        ),
      ]);
      expect(moved.status, JSON.stringify(moved.body.error)).toBe(200);
      for (const r of others)
        // too late is a legal answer (the work is with the new person), a deadlock is not
        expect(r.body.error?.message ?? '').not.toContain('concurrent change');
      // moved work gets its visit when that day is published: the weekly items count, a second open visit never
      const twice = await h.owner.visit.groupBy({
        by: ['customerId'],
        where: { tenantId: f.tenantId, deletedAt: null, status: f.visitOpen.status },
        _count: true,
      });
      expect(twice.filter((x) => x._count !== 1)).toEqual([]);
      const live = await h.owner.planItem.groupBy({
        by: ['customerId'],
        where: { tenantId: f.tenantId, deletedAt: null, state: { in: ['PLANNED', 'PENDING'] }, sourceItemId: null },
        _count: true,
      });
      expect(live.map((x) => x._count)).toEqual(Array.from({ length: 20 }, () => 1));
    });

    it('approved after the work moved on another way: closes without moving anything and says why', async () => {
      const { f, w, e, request } = await withRule('HCM2C', true);
      await h.owner.planItem.update({ where: { id: w.itemId }, data: { state: 'REASSIGNED' } });
      expect((await approve(f, request)).status).toBeLessThan(300);
      expect(await visits(f)).toEqual(['first PLANNED']);
      expect(await records(f)).toEqual([]);
      expect((await exceptions(f))[0]).toMatchObject({ status: 'CLOSED', approvalRequestId: null });
      expect(await lastAction(e.id)).toMatchObject({
        reason: 'WORK_NOT_CURRENT',
        params: expect.objectContaining({ approval: 'APPROVED' }),
      });
    });
  });

  describe('M3 the first person is absent, then the visit is handed over', () => {
    const absentThenHandedOver = async (code: string) => {
      const f = await handoverFixture(h, code);
      const d = shift(f.mon, 1);
      const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, d, f.customers[0]!);
      for (const u of [f.taker, f.third]) await f.plan(u, 'WEEK', f.mon);
      await f.plan(f.third, 'DAY', d);
      const event = (await absent(f, f.first, d)).body.data.id as string;
      await f.handOver(f.first, f.taker).expect(200);
      return { f, d, w, event };
    };

    it('the absence is settled and shows what happened to the work', async () => {
      const { f, d, w, event } = await absentThenHandedOver('HCM3A');
      const [e] = await exceptions(f);
      expect(e).toMatchObject({ kind: 'ABSENCE', status: 'CLOSED' });
      const r = (await f.get(`/replanning-events/${event}`).expect(200)).body.data;
      expect(r).toMatchObject({ openCount: 0, affected: [{ id: e!.id, status: 'CLOSED', lastAction: 'CLOSE' }] });
      const detail = (await f.get(`/exceptions/${e!.id}`).expect(200)).body.data;
      expect(detail.actions.at(-1)).toMatchObject({
        reason: 'HANDED_OVER',
        newUserId: f.taker,
        newDate: d,
        newVisitId: w.visitId,
      });
      expect(detail.chain).toMatchObject([{ decision: 'REASSIGN', newUserId: f.taker }]);
      expect((await act(f, { action: 'REASSIGN', userId: f.third, date: d, reason: 'Help' }, e!.id)).status).toBe(409);
      expect(await visits(f)).toEqual(['taker PLANNED']);
    });

    it('the week closes: one piece of work is carried once, for the person who has it', async () => {
      const { f } = await absentThenHandedOver('HCM3B');
      for (const u of [f.first, f.taker]) await f.plan(u, 'WEEK', shift(f.mon, 7));
      expect(await closeWeek(f)).toMatchObject({ carried: 1, kept: 0, visitsCancelled: 1 });
      expect(await records(f)).toEqual(['REASSIGN taker planned', 'CARRY_FORWARD taker planned']);
      expect(await states(f, f.first)).toEqual(['REASSIGNED']);
    });

    it('an old open exception of work that moved on: refused, only closing is offered, the week does not carry it', async () => {
      const { f, d } = await absentThenHandedOver('HCM3C');
      const [e] = await exceptions(f);
      await h.owner.exceptionEvent.update({ where: { id: e!.id }, data: { status: 'OPEN' } });
      const offered = (await f.get(`/exceptions/${e!.id}`).expect(200)).body.data.availableActions;
      expect((offered as { action: string }[]).map((a) => a.action)).not.toContain('REASSIGN');
      for (const body of [
        { action: 'REASSIGN', userId: f.third, date: d, reason: 'Help' },
        { action: 'CANCEL', reason: 'Not needed' },
      ]) {
        const r = await act(f, body, e!.id);
        expect([r.status, r.body.error?.details?.reason]).toEqual([409, 'WORK_NOT_CURRENT']);
      }
      expect(await closeWeek(f)).toMatchObject({ carried: 1, kept: 1 });
      expect(await states(f, f.first)).toEqual(['REASSIGNED']);
      expect((await act(f, { action: 'CLOSE', reason: 'Handed over' }, e!.id)).status).toBe(200);
    });
  });

  describe('M4 handed over, then the new person is absent before the day is planned', () => {
    const handedOverThenAbsent = async (code: string) => {
      const f = await handoverFixture(h, code);
      const d = shift(f.mon, 1);
      const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, d, f.customers[0]!);
      for (const u of [f.taker, f.third]) await f.plan(u, 'WEEK', f.mon);
      await f.plan(f.third, 'DAY', d);
      await f.handOver(f.first, f.taker).expect(200);
      await absent(f, f.taker, d);
      const [e] = await exceptions(f);
      expect(e).toMatchObject({ kind: 'ABSENCE', userId: f.taker, visitId: w.visitId });
      return { f, d, w, e: e! };
    };

    it('given to a third person: one open visit', async () => {
      const { f, d } = await handedOverThenAbsent('HCM4A');
      expect((await act(f, { action: 'REASSIGN', userId: f.third, date: d, reason: 'Help' })).status).toBe(200);
      expect(await visits(f)).toEqual(['taker CANCELLED', 'third PLANNED']);
    });

    it('cancelled: no visit stays open, also when the exception does not name it', async () => {
      const { f, e } = await handedOverThenAbsent('HCM4B');
      await h.owner.exceptionEvent.update({ where: { id: e.id }, data: { visitId: null } });
      expect((await act(f, { action: 'CANCEL', reason: 'Not needed' })).status).toBe(200);
      expect(await visits(f)).toEqual(['taker CANCELLED']);
    });
  });

  describe('the same two patterns in other places', () => {
    it('the weekly item carries the visit, the day is planned but not published: begun and completed stay one visit', async () => {
      for (const [code, actions] of [
        ['HCX1A', ['check_in']],
        ['HCX1B', ['check_in', 'complete']],
      ] as const) {
        const f = await handoverFixture(h, code, { thisWeek: true });
        const today = f.A.today;
        const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, today, f.customers[0]!);
        await f.plan(f.taker, 'WEEK', f.mon);
        await f.handOver(f.first, f.taker).expect(200);
        await generateDay(f, f.taker, today);
        const push = await phone(f);
        for (const a of actions) await push(w.visitId, a);
        await publishDay(f, f.taker, today);
        expect(await visits(f)).toHaveLength(1);
        const done = actions.length > 1;
        expect(await states(f, f.taker)).toEqual(done ? ['EXECUTED', 'EXECUTED'] : ['PLANNED', 'PLANNED']);
      }
    });

    it('handed over again while the draft day of the second person exists: its copy does not make a new visit', async () => {
      const f = await handoverFixture(h, 'HCX2');
      const d = shift(f.mon, 1);
      const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, d, f.customers[0]!);
      for (const u of [f.taker, f.third]) await f.plan(u, 'WEEK', f.mon);
      await f.handOver(f.first, f.taker).expect(200);
      await generateDay(f, f.taker, d);
      await f.handOver(f.taker, f.third).expect(200);
      await publishDay(f, f.taker, d);
      expect(await states(f, f.taker)).toEqual(['REASSIGNED', 'REASSIGNED']);
      expect((await f.liveVisits()).map((v) => [v.id, v.userId])).toEqual([[w.visitId, f.third]]);
    });

    it('absent and missed are one piece of work: carried once; a planned move settles the absence', async () => {
      const f = await handoverFixture(h, 'HCX3');
      const d = shift(f.mon, 1);
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      const a = await f.work(mine, f.first, d, f.customers[0]!);
      const b = await f.work(mine, f.first, d, f.customers[1]!);
      await f.plan(f.third, 'WEEK', f.mon);
      await absent(f, f.first, d);
      // `a` is missed too
      await h.owner.planItem.update({ where: { id: a.itemId }, data: { state: 'MISSED' } });
      await h.owner.exceptionEvent.create({
        data: {
          tenantId: f.tenantId,
          kind: 'MISSED',
          userId: f.first,
          customerId: f.customers[0]!,
          planItemId: a.itemId,
          date: day(d),
          source: 'SYNC',
        },
      });
      const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id: mine } });
      const move = { version, itemIds: [b.itemId], action: 'REASSIGN', userId: f.third, date: d, reason: 'Help' };
      expect((await f.post(`/plans/${mine}/items/move`, move)).status).toBeLessThan(300);
      const absence = (await exceptions(f)).find((e) => e.kind === 'ABSENCE' && e.planItemId === b.itemId)!;
      expect(absence.status).toBe('CLOSED');
      expect(await lastAction(absence.id)).toMatchObject({ reason: 'WORK_MOVED', newUserId: f.third });
      const r = await closeWeek(f);
      // a (first) once, b (third) once
      expect(r).toMatchObject({ carried: 2, kept: 0 });
      expect(await records(f)).toEqual(
        expect.arrayContaining(['REASSIGN third planned', 'CARRY_FORWARD first waits', 'CARRY_FORWARD third waits']),
      );
      expect(await records(f)).toHaveLength(3);
      expect((await exceptions(f)).filter((e) => e.status === 'OPEN')).toEqual([]);
    });
  });

  describe('review of 3032474', () => {
    const wait = (ms: number) => new Promise((z) => setTimeout(z, ms));
    it('the week closure locks its exceptions in the order of their ids, as decisions about several of them do', async () => {
      const f = await handoverFixture(h, 'HCLOCK', { customers: 8 });
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      // the largest id is stored first and is the newest
      const ids = Array.from({ length: 8 }, () => randomUUID()).sort();
      for (const [k, id] of [...ids].reverse().entries()) {
        const { itemId } = await f.work(mine, f.first, shift(f.mon, k % 5), f.customers[k]!);
        await h.owner.planItem.update({ where: { id: itemId }, data: { state: 'MISSED' } });
        const at = { date: day(shift(f.mon, k % 5)), createdAt: new Date(Date.now() - k * 1_000) };
        await h.owner.exceptionEvent.create({
          data: {
            ...at,
            ...{ id, tenantId: f.tenantId, kind: 'MISSED', userId: f.first, planItemId: itemId, source: 'SYNC' },
            customerId: f.customers[k]!,
          },
        });
      }
      let closed: Promise<unknown> | undefined;
      const free = await h.owner.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT 1 FROM exception_events WHERE id = ${ids[0]}::uuid FOR UPDATE`;
          const [me] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          // the plan of the statement decides in which order it takes the rows: here as they are stored
          closed = closeWeek(f, async (own) => {
            await own.$executeRaw`SET LOCAL enable_indexscan = off`;
            await own.$executeRaw`SET LOCAL enable_bitmapscan = off`;
          });
          for (let i = 0; i < 200; i++) {
            const [x] = await h.owner.$queryRaw<{ n: number }[]>`
              SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${me!.pid}::int = ANY(pg_blocking_pids(pid))`;
            if (x!.n) break;
            await wait(50);
          }
          // while it waits for the first one it holds none of the others
          return tx.$queryRaw<{ id: string }[]>`
            SELECT id::text FROM exception_events WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE SKIP LOCKED`;
        },
        { timeout: 30_000 },
      );
      expect(free.map((x) => x.id)).toEqual(ids);
      expect(await closed).toMatchObject({ carried: 8 });
    });

    const reassign = async (f: HandoverFixture, date: string) => {
      const r = await h.owner.carryForwardRecord.findFirstOrThrow({ where: { tenantId: f.tenantId, closedAt: null } });
      return f.post(`/carry-forwards/${r.id}/reassign`, { userId: f.third, date, reason: 'Nearer' });
    };
    const cancelWeek = async (f: HandoverFixture, id: string) => {
      const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id } });
      const r = await f.post(`/plans/${id}/transitions`, { version, action: 'cancel', comment: 'New one' });
      expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    };
    const planThird = async (f: HandoverFixture, d: string) => {
      await f.plan(f.third, 'WEEK', f.mon);
      await absorb(f);
      await generateDay(f, f.third, d);
      await publishDay(f, f.third, d);
    };

    it('M5 waiting work whose visit has begun cannot be given to somebody else', async () => {
      const { f, today, w } = await waitingWork('HCM5A');
      const push = await phone(f);
      await push(w.visitId, 'check_in');
      const r = await reassign(f, today);
      expect([r.status, r.body.error?.details?.reason]).toEqual([409, 'WORK_NOT_CURRENT']);
      await push(w.visitId, 'complete');
      await planThird(f, today);
      expect(await visits(f)).toEqual(['taker COMPLETED']);
      expect(await records(f)).toEqual(['REASSIGN taker closed']);
    });

    it('M5 a reassignment approved after the visit began moves nothing and says why', async () => {
      const { f, today, w } = await waitingWork('HCM5B');
      const definition = {
        triggerActions: ['reassign'],
        steps: [{ route: { type: 'USERS', userIds: [f.A.managerId] }, mode: 'ANY', slaHours: 2 }],
      };
      const labels = { en: 'R', hi: 'R', mr: 'R' };
      const rule = { key: 'mv', labels, entityKey: 'carry_forward', definition, reason: 't' };
      await f.post('/studio/approval-rules', rule).expect(201);
      await f.post('/studio/approval-rules/mv/publish', { version: 1, reason: 'go' }).expect(201);
      expect((await reassign(f, today)).status).toBe(200);
      const push = await phone(f);
      await push(w.visitId, 'check_in');
      const request = await h.owner.approvalRequest.findFirstOrThrow({
        where: { tenantId: f.tenantId, status: 'PENDING', entityKey: 'carry_forward' },
      });
      const web = await webLogin(h, f.A.code, '9876543211');
      const done = await h
        .http()
        .post(`/api/v1/approvals/requests/${request.id}/actions`)
        .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
        .send({ action: 'APPROVE', operationId: randomUUID(), version: request.version });
      expect(done.status, JSON.stringify(done.body.error)).toBe(201);
      expect(await records(f)).toEqual(['REASSIGN taker waits']);
      expect(
        await h.owner.auditLog.findFirst({ where: { tenantId: f.tenantId, action: 'planning.waiting_work_kept' } }),
      ).toMatchObject({ reason: 'WORK_NOT_CURRENT' });
      await push(w.visitId, 'complete');
      await planThird(f, today);
      expect(await visits(f)).toEqual(['taker COMPLETED']);
    });

    it('K2 the visit completed at the moment its waiting reassignment is approved: never a deadlock, one of the two', async () => {
      const definition = {
        triggerActions: ['reassign'],
        steps: [{ route: { type: 'USERS', userIds: [] as string[] }, mode: 'ANY', slaHours: 2 }],
      };
      const labels = { en: 'R', hi: 'R', mr: 'R' };
      for (const [i, code] of ['HCK2A', 'HCK2B', 'HCK2C', 'HCK2D', 'HCK2E', 'HCK2F'].entries()) {
        const { f, today, w } = await waitingWork(code);
        definition.steps[0]!.route.userIds = [f.A.managerId];
        const rule = { key: 'mv', labels, entityKey: 'carry_forward', definition, reason: 't' };
        await f.post('/studio/approval-rules', rule).expect(201);
        await f.post('/studio/approval-rules/mv/publish', { version: 1, reason: 'go' }).expect(201);
        expect((await reassign(f, today)).status).toBe(200);
        const push = await phone(f);
        await push(w.visitId, 'check_in');
        const request = await h.owner.approvalRequest.findFirstOrThrow({
          where: { tenantId: f.tenantId, status: 'PENDING', entityKey: 'carry_forward' },
        });
        const web = await webLogin(h, f.A.code, '9876543211');
        const [done] = await Promise.all([
          wait(i * 6).then(() =>
            h
              .http()
              .post(`/api/v1/approvals/requests/${request.id}/actions`)
              .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
              .send({ action: 'APPROVE', operationId: randomUUID(), version: request.version }),
          ),
          push(w.visitId, 'complete'), // accepted, or the test fails there
        ]);
        if (done.status !== 201)
          expect([done.status, done.body.error?.details?.reason]).toEqual([409, 'ALREADY_DECIDED']);
        expect(await visits(f)).toEqual(['taker COMPLETED']);
        expect(await records(f)).toEqual(['REASSIGN taker closed']);
      }
    });

    it('K-a moves between the same two plans in both directions wait for each other', async () => {
      for (const [i, code] of ['HCKAA', 'HCKAB', 'HCKAC', 'HCKAD', 'HCKAE', 'HCKAF'].entries()) {
        const f = await handoverFixture(h, code, { customers: 16 });
        const d = shift(f.mon, 1);
        const plans = { first: await f.plan(f.first, 'WEEK', f.mon), taker: await f.plan(f.taker, 'WEEK', f.mon) };
        const mine: string[] = [];
        const theirs: string[] = [];
        for (let k = 0; k < 8; k++) mine.push((await f.work(plans.first, f.first, d, f.customers[k]!)).itemId);
        for (let k = 8; k < 16; k++) theirs.push((await f.work(plans.taker, f.taker, d, f.customers[k]!)).itemId);
        const version = async (id: string) => (await h.owner.plan.findUniqueOrThrow({ where: { id } })).version;
        const move = (plan: string, v: number, itemIds: string[], userId: string) =>
          f.post(`/plans/${plan}/items/move`, { version: v, itemIds, action: 'REASSIGN', userId, reason: 'Help' });
        const [v1, v2] = [await version(plans.first), await version(plans.taker)];
        const both = await Promise.all([
          wait(i % 2 ? i * 4 : 0).then(() => move(plans.first, v1, mine, f.taker)),
          wait(i % 2 ? 0 : i * 4).then(() => move(plans.taker, v2, theirs, f.first)),
        ]);
        // whoever comes second finds a plan that has just received work: the ordinary answer to a changed plan
        const late = both.filter((r) => r.status >= 300);
        expect(late).toHaveLength(1);
        expect(late[0]).toMatchObject({ status: 409, body: { error: { details: { reason: 'VERSION_CONFLICT' } } } });
        const again =
          both[0].status >= 300
            ? await move(plans.first, await version(plans.first), mine, f.taker)
            : await move(plans.taker, await version(plans.taker), theirs, f.first);
        expect(again.status, JSON.stringify(again.body.error)).toBeLessThan(300);
        const live = (userId: string) =>
          h.owner.planItem.count({ where: { tenantId: f.tenantId, userId, deletedAt: null, state: 'PLANNED' } });
        expect([await live(f.first), await live(f.taker)]).toEqual([8, 8]);
      }
    });

    it('K4 work moved within the plan, then the week cancelled: it waits under its present day', async () => {
      const f = await handoverFixture(h, 'HCK4');
      const [d1, d2] = [shift(f.mon, 1), shift(f.mon, 3)];
      const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, d1, f.customers[0]!);
      const week = await f.plan(f.taker, 'WEEK', f.mon);
      await f.handOver(f.first, f.taker).expect(200);
      const record = () => h.owner.carryForwardRecord.findFirstOrThrow({ where: { tenantId: f.tenantId } });
      expect((await record()).newDate).toEqual(day(d1));
      const item = await h.owner.planItem.findFirstOrThrow({
        where: { tenantId: f.tenantId, userId: f.taker, state: 'PLANNED' },
      });
      await h.owner.planItem.update({ where: { id: item.id }, data: { date: day(d2) } });
      await h.owner.visit.update({ where: { id: w.visitId }, data: { plannedDate: day(d2) } });
      await cancelWeek(f, week);
      expect(await records(f)).toEqual(['REASSIGN taker waits']);
      expect((await record()).newDate).toEqual(day(d2));
      await f.plan(f.taker, 'WEEK', f.mon);
      await absorb(f);
      const planned = await h.owner.planItem.findMany({
        where: { tenantId: f.tenantId, userId: f.taker, state: 'PLANNED' },
      });
      expect(planned.map((i) => i.date)).toEqual([day(d2)]);
    });

    it.each(['hand-over', 'move'])(
      'S1 the week is cancelled after its day was published, then planned again (%s): one open visit',
      async (how) => {
        const f = await handoverFixture(h, how === 'move' ? 'HCS1M' : 'HCS1H');
        const d = shift(f.mon, 1);
        const mine = await f.plan(f.first, 'WEEK', f.mon);
        const week = await f.plan(f.taker, 'WEEK', f.mon);
        const w = await f.work(mine, f.first, d, f.customers[0]!);
        if (how === 'hand-over') await f.handOver(f.first, f.taker).expect(200);
        else {
          const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id: mine } });
          const move = { version, itemIds: [w.itemId], action: 'REASSIGN', userId: f.taker, date: d, reason: 'Help' };
          expect((await f.post(`/plans/${mine}/items/move`, move)).status).toBeLessThan(300);
        }
        const again = async () => {
          await absorb(f);
          await generateDay(f, f.taker, d);
          await publishDay(f, f.taker, d);
          return (await visits(f)).filter((v) => v.endsWith('PLANNED'));
        };
        expect(await again()).toEqual(['taker PLANNED']);
        await cancelWeek(f, week);
        await f.plan(f.taker, 'WEEK', f.mon);
        expect(await again()).toEqual(['taker PLANNED']);
        expect((await states(f, f.taker)).sort()).toEqual(['CANCELLED', 'PLANNED']);
      },
    );

    it('S1 the day is only a draft when the week is cancelled: planned again once', async () => {
      const f = await handoverFixture(h, 'HCS1D');
      const d = shift(f.mon, 1);
      const week = await f.plan(f.taker, 'WEEK', f.mon);
      await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, d, f.customers[0]!);
      await f.handOver(f.first, f.taker).expect(200);
      await generateDay(f, f.taker, d);
      await cancelWeek(f, week);
      await f.plan(f.taker, 'WEEK', f.mon);
      await absorb(f);
      await generateDay(f, f.taker, d);
      await publishDay(f, f.taker, d);
      expect(await visits(f)).toEqual(['taker PLANNED']);
      expect((await states(f, f.taker)).sort()).toEqual(['CANCELLED', 'CANCELLED', 'PLANNED', 'PLANNED']);
    });

    it('S2 the week is cancelled, then the visit handed over and missed: the work is still there to decide', async () => {
      const f = await handoverFixture(h, 'HCS2', { thisWeek: true });
      const d = f.A.today;
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      const { id: item } = await h.owner.planItem.create({
        data: {
          tenantId: f.tenantId,
          planId: mine,
          userId: f.first,
          date: day(d),
          itemType: 'VISIT',
          state: 'PLANNED',
          customerId: f.customers[0]!,
        },
      });
      await generateDay(f, f.first, d);
      await publishDay(f, f.first, d);
      await cancelWeek(f, mine);
      await f.plan(f.taker, 'WEEK', f.mon);
      await f.handOver(f.first, f.taker).expect(200);
      expect(await records(f)).toEqual(['REASSIGN taker planned']);
      expect(await h.owner.carryForwardRecord.findFirstOrThrow({ where: { tenantId: f.tenantId } })).toMatchObject({
        originItemId: item,
      });
      const visit = await h.owner.visit.findFirstOrThrow({ where: { tenantId: f.tenantId, deletedAt: null } });
      await (
        await phone(f)
      )(visit.id, 'mark_missed', {
        missedReason: (
          await h.owner.masterValue.findFirstOrThrow({
            where: { tenantId: f.tenantId, list: { key: 'missed_reason' } },
          })
        ).code,
        notes: 'closed',
      });
      await f.plan(f.third, 'WEEK', f.mon);
      const r = await act(f, { action: 'REASSIGN', userId: f.third, date: d, reason: 'Help' });
      expect(r.status, JSON.stringify(r.body.error)).toBe(200);
      expect(await records(f)).toEqual(['REASSIGN taker planned', 'REASSIGN third planned']);
      expect(await states(f, f.third)).toEqual(['PLANNED']);
    });

    it.each([true, false])(
      'begun, moved to next week, then completed (week cancelled: %s): finished work is not planned again',
      async (cancelled) => {
        const f = await handoverFixture(h, cancelled ? 'HCKB1' : 'HCKB2', { thisWeek: true });
        const d = f.A.today;
        const week = await f.plan(f.taker, 'WEEK', f.mon);
        const { id: item } = await h.owner.planItem.create({
          data: {
            tenantId: f.tenantId,
            planId: week,
            userId: f.taker,
            date: day(d),
            itemType: 'VISIT',
            state: 'PLANNED',
            customerId: f.customers[0]!,
          },
        });
        await generateDay(f, f.taker, d);
        await publishDay(f, f.taker, d);
        const visit = await h.owner.visit.findFirstOrThrow({ where: { tenantId: f.tenantId, deletedAt: null } });
        const push = await phone(f);
        await push(visit.id, 'check_in');
        if (cancelled) await cancelWeek(f, week);
        const daily = await h.owner.planItem.findFirstOrThrow({ where: { sourceItemId: item, deletedAt: null } });
        const from = cancelled ? daily : await h.owner.planItem.findUniqueOrThrow({ where: { id: item } });
        const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id: from.planId } });
        const next = shift(f.mon, 7);
        const r = await f.post(`/plans/${from.planId}/items/move`, {
          version,
          action: 'RESCHEDULE',
          itemIds: [from.id],
          date: next,
          reason: 'Later',
        });
        expect(r.status, JSON.stringify(r.body.error)).toBe(200);
        await push(visit.id, 'complete');
        const waits = await h.owner.carryForwardRecord.count({
          where: { tenantId: f.tenantId, toItemId: null, closedAt: null },
        });
        expect(waits).toBe(0);
        await f.plan(f.taker, 'WEEK', next);
        await absorb(f);
        expect(
          await h.owner.planItem.count({
            where: { tenantId: f.tenantId, date: day(next), state: { in: ['PLANNED', 'PENDING'] }, deletedAt: null },
          }),
        ).toBe(0);
      },
    );

    it('S3 given to somebody else at the moment the week takes it in: planned for nobody twice', async () => {
      const { f, today, w } = await waitingWork('HCS3');
      await f.plan(f.taker, 'WEEK', f.mon);
      const record = await h.owner.carryForwardRecord.findFirstOrThrow({ where: { tenantId: f.tenantId } });
      let planning: Promise<unknown> = Promise.resolve();
      // the reassignment is under way (record locked) when the plan reads what waits
      await h.owner.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM carry_forward_records WHERE id = ${record.id}::uuid FOR UPDATE`;
        planning = absorb(f);
        await new Promise((r) => setTimeout(r, 700));
        const { id: _id, version: _v, createdAt: _c, pendingAction: _p, ...rest } = record;
        const next = await tx.carryForwardRecord.create({ data: { ...rest, newUserId: f.third, chainCount: 2 } });
        await tx.carryForwardRecord.update({
          where: { id: record.id },
          data: { closedAt: new Date(), supersededById: next.id },
        });
        await tx.visit.update({ where: { id: w.visitId }, data: { userId: f.third, version: { increment: 1 } } });
      });
      await planning;
      expect(await states(f, f.taker)).toEqual([]);
      await planThird(f, today);
      expect(await visits(f)).toEqual(['third PLANNED']);
      expect(await states(f, f.taker)).toEqual([]);
    });
  });

  it('the visit step of an issue is done by the new person, whose week has no plan item for it', async () => {
    const f = await handoverFixture(h, 'HCISS', { thisWeek: true });
    const issue = await h.owner.issue.create({
      data: {
        tenantId: f.tenantId,
        title: 'Check display',
        ownerUserId: f.first,
        customerId: f.customers[0]!,
        ...(await f.wf('issue', 'OPEN')),
      },
    });
    const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, f.A.today, f.customers[0]!, {
      source: 'ISSUE',
      originIssueId: issue.id,
    });
    await f.handOver(f.first, f.taker).expect(200);
    const step = await phone(f);
    await step(w.visitId, 'check_in');
    expect((await h.owner.issue.findUniqueOrThrow({ where: { id: issue.id } })).visitId).toBeNull();
    await step(w.visitId, 'complete');
    expect((await h.owner.issue.findUniqueOrThrow({ where: { id: issue.id } })).visitId).toBe(w.visitId);
    expect(await h.owner.issueComment.count({ where: { issueId: issue.id, kind: 'VISIT_COMPLETED' } })).toBe(1);
  });

  it('completed after its work was moved into a week without a plan: the waiting work ends with it', async () => {
    const f = await handoverFixture(h, 'HCLATE', { thisWeek: true });
    const week = await f.plan(f.taker, 'WEEK', f.mon);
    const w = await f.work(week, f.taker, f.A.today, f.customers[0]!);
    const step = await phone(f);
    await step(w.visitId, 'check_in');
    const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id: week } });
    const next = shift(f.mon, 8);
    const r = await f.post(`/plans/${week}/items/move`, {
      version,
      itemIds: [w.itemId],
      action: 'RESCHEDULE',
      date: next,
      reason: 'Next week',
    });
    expect(r.status, JSON.stringify(r.body.error)).toBeLessThan(300);
    expect(await records(f)).toEqual(['RESCHEDULE taker waits']);
    expect(await states(f, f.taker)).toEqual(['RESCHEDULED']);
    await step(w.visitId, 'complete');
    expect(await records(f)).toEqual(['RESCHEDULE taker closed']);
    expect(await states(f, f.taker)).toEqual(['EXECUTED']);
    const [e] = await exceptions(f);
    expect(await h.owner.exceptionAction.count({ where: { exceptionId: e!.id, action: 'LATE_COMPLETION' } })).toBe(1);
    // the plan of that week, made later, does not bring the work back
    await f.plan(f.taker, 'WEEK', shift(f.mon, 7));
    await absorb(f);
    expect(await states(f, f.taker)).toEqual(['EXECUTED']);
    expect(await visits(f)).toEqual(['taker COMPLETED']);
  });
});
