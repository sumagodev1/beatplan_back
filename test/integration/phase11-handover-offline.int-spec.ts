import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { PrismaSyncStore } from '../../src/sync/prisma-sync.store.js';
import { VisitHandoverService } from '../../src/visits/visit-handover.service.js';
import { plainJpeg, sha256 } from '../support/files.js';
import { placeOn } from '../support/hierarchy.js';
import { day, handoverFixture, type HandoverFixture, shift } from '../support/handover.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const POS = { lat: 19.9975, lng: 73.7898 };
type Res = {
  operationId: string;
  status: string;
  serverVersion?: number;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
type Conflict = {
  id: string;
  visitId: string;
  cause: string;
  refusal: { code: string; reason: string | null } | null;
  payload: Record<string, unknown> | null;
  payloadHidden: boolean;
  positionsRemoved: boolean;
  plannedDate: string;
  otherFiles: { fileId: string; conflictId: string }[];
  submittedBy: { id: string };
  heldBy: { id: string };
  handedOverBy: { id: string } | null;
  files: { id: string; status: string }[];
};

/** P11-C49: offline work of the first person that arrives after the visit was handed over. */
describeDb('Phase 11 — P11-C49: offline work after a hand-over', () => {
  let h: Harness;
  let F: HandoverFixture;
  let first: Session;
  let taker: Session;
  let third: Session;
  let admin: WebSession;
  let aWeek: string;
  let aDay: string;
  let bWeek: string;
  let next = 0;
  let adminId: string;

  const push = async (s: Session, ops: Record<string, unknown>[], deviceTime = new Date().toISOString()) =>
    (
      await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send({ deviceTime, operations: ops })
        .expect(200)
    ).body.data.results as Res[];
  const act = (visitId: string, action: string, baseVersion: number, min: number, payload: object = {}) =>
    syncOp({ entity: 'visit', entityId: visitId, op: 'ACTION', action, baseVersion, clientTime: ago(min), payload });
  const visit = (id: string) => h.owner.visit.findUniqueOrThrow({ where: { id } });
  const version = async (id: string) => (await visit(id)).version;
  const items = (visitId: string) =>
    h.owner.planItem.findMany({
      where: { tenantId: F.tenantId, customerId: customerOf.get(visitId)!, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });
  const customerOf = new Map<string, string>();
  /** a new open visit of the first person today, with weekly item and daily copy */
  const planned = async (opts: { item?: boolean } = {}) => {
    const c = F.customers[next++]!;
    const w = await F.work(aWeek, F.first, F.A.today, c);
    customerOf.set(w.visitId, c);
    if (opts.item === false) {
      await h.owner.visit.update({ where: { id: w.visitId }, data: { planItemId: null } });
      await h.owner.planItem.delete({ where: { id: w.itemId } });
      return { ...w, dayItemId: null, v: await version(w.visitId) };
    }
    const d = await h.owner.planItem.create({
      data: {
        tenantId: F.tenantId,
        planId: aDay,
        userId: F.first,
        date: day(F.A.today),
        itemType: 'VISIT',
        state: 'PLANNED',
        customerId: c,
        visitId: w.visitId,
        sourceItemId: w.itemId,
      },
    });
    await h.owner.planItem.update({ where: { id: w.itemId }, data: { visitId: null } });
    await h.owner.visit.update({ where: { id: w.visitId }, data: { planItemId: d.id } });
    return { ...w, dayItemId: d.id, v: await version(w.visitId) };
  };
  const handOver = async (from: string, to: string) => {
    await F.handOver(from, to).expect(200);
    await new Promise((r) => setTimeout(r, 5));
  };
  const conflicts = (visitId: string) =>
    h.owner.visitHandoverConflict.findMany({ where: { visitId }, orderBy: { createdAt: 'asc' } });
  const adminList = async (q: string, s: WebSession = admin) =>
    (await h.http().get(`${api}/admin/visits/handover-conflicts?${q}`).set(s.headers).expect(200)).body
      .data as Conflict[];
  const mine = async (s: Session) =>
    (await h.http().get(`${api}/mobile/visits/handover-conflicts?pageSize=100`).set(s.headers).expect(200)).body
      .data as Conflict[];
  const requests = async (templateKey: string, visitId: string) =>
    (
      await h.owner.outboxEvent.findMany({
        where: { tenantId: F.tenantId, eventType: 'notification.requested', aggregateId: visitId },
      })
    )
      .map((e) => e.payload as { templateKey: string; recipients: string[]; dedupeKey: string })
      .filter((p) => p.templateKey === templateKey);

  beforeAll(async () => {
    h = await createHarness();
    F = await handoverFixture(h, 'P11HOFF', { customers: 80, thisWeek: true });
    await h.owner.tenant.update({
      where: { id: F.tenantId },
      data: {
        policyDefaults: {
          visit: { requireAttendance: false, minDurationMin: 0, photoRequired: false },
          planning: { maxVisitsPerDay: 60 },
        } as never,
      },
    });
    adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: F.tenantId, email: F.A.adminEmail } })).id;
    const seen = await h.owner.user.findUniqueOrThrow({ where: { id: F.first } });
    await h.owner.user.updateMany({
      where: { id: { in: [F.taker, F.third] } },
      data: {
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: seen.locationDisclosureVersion,
      },
    });
    aWeek = await F.plan(F.first, 'WEEK', F.mon);
    aDay = await F.plan(F.first, 'DAY', F.A.today);
    bWeek = await F.plan(F.taker, 'WEEK', F.mon);
    first = await login(h, F.A.code);
    taker = await login(h, F.A.code, F.mobiles.taker);
    third = await login(h, F.A.code, F.mobiles.third);
    admin = await webLogin(h, F.A.code, F.A.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  it('done before the hand-over, not started since: accepted, back with the first person, the new work cancelled', async () => {
    const w = await planned();
    await handOver(F.first, F.taker);
    expect((await visit(w.visitId)).userId).toBe(F.taker);
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: F.tenantId } });
    const [r1] = await push(first, [act(w.visitId, 'check_in', w.v, 40, POS)]);
    expect(r1).toMatchObject({ status: 'ACCEPTED', serverRecord: { id: w.visitId } });
    const [r2] = await push(first, [act(w.visitId, 'complete', r1!.serverVersion!, 20, { outcome: 'ORDER' })]);
    expect(r2!.error).toBeUndefined();
    expect(r2!.status).toBe('ACCEPTED');
    const v = await visit(w.visitId);
    expect(v).toMatchObject({ userId: F.first, planItemId: w.dayItemId, outcome: 'ORDER' });
    expect(v.checkInAt!.getTime()).toBeLessThan(Date.now() - 39 * 60_000);
    expect(v.completedAt).not.toBeNull();
    const its = await items(w.visitId);
    expect(its.filter((i) => i.userId === F.first).map((i) => i.state)).toEqual(['EXECUTED', 'EXECUTED']);
    expect(its.filter((i) => i.userId === F.taker).map((i) => [i.state, i.visitId])).toEqual([['CANCELLED', null]]);
    const recs = await h.owner.carryForwardRecord.findMany({ where: { fromVisitId: w.visitId } });
    expect(recs).toHaveLength(1);
    expect(recs[0]!.closedAt).not.toBeNull();
    const history = await h.owner.planVersion.findMany({ where: { planId: bWeek, reason: 'HANDOVER_CONFLICT' } });
    expect(history).toHaveLength(1);
    expect(await conflicts(w.visitId)).toEqual([]);
    // told: both people and the one who handed it over
    const told = await requests('visit.handover_returned', w.visitId);
    expect(new Set(told.flatMap((t) => t.recipients))).toEqual(new Set([F.first, F.taker, adminId]));
    expect(
      await h.owner.auditLog.count({
        where: { tenantId: F.tenantId, action: 'visit.handed_back', entityId: w.visitId },
      }),
    ).toBe(1);
    // both people's days are marked for new figures, and the work counts for the first person only
    const marks = await h.owner.kpiDirtyMark.findMany({ where: { tenantId: F.tenantId, date: day(F.A.today) } });
    expect(new Set(marks.map((m) => m.userId))).toEqual(new Set([F.first, F.taker]));
  });

  it('an app below the minimum version: update first, nothing of the push is processed or kept (P11-C59)', async () => {
    const w = await planned();
    const lost = await planned();
    await handOver(F.first, F.taker);
    // the new person has begun the second one: this work ends as a conflict record
    const [begun] = await push(taker, [act(lost.visitId, 'check_in', await version(lost.visitId), 1, POS)]);
    expect(begun!.status).toBe('ACCEPTED');
    const ops = [
      act(w.visitId, 'check_in', w.v, 40, POS),
      act(lost.visitId, 'check_in', lost.v, 40, { ...POS, photoFileIds: [randomUUID()] }),
    ];
    const opIds = ops.map((o) => (o as { operationId: string }).operationId);
    const key = randomUUID();
    const send = () =>
      h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set({ ...first.headers, 'Idempotency-Key': key })
        .send({ deviceTime: new Date().toISOString(), operations: ops });
    const platform = first.headers['X-App-Platform'] as 'android' | 'ios';
    const before = await h.owner.appVersion.findUniqueOrThrow({ where: { platform } });
    const state = async () => ({
      visits: await Promise.all([visit(w.visitId), visit(lost.visitId)]),
      processed: await h.owner.processedSyncOperation.count({ where: { operationId: { in: opIds } } }),
      kept: await h.owner.visitHandoverConflict.count({ where: { operationId: { in: opIds } } }),
      files: await h.owner.fileMetadata.count({ where: { parentId: lost.visitId } }),
      told: (await requests('visit.handover_conflict', lost.visitId)).length,
    });
    const was = await state();
    await h.owner.appVersion.update({
      where: { platform },
      data: { latestBuild: 9999, minimumSupportedBuild: 9999 },
    });
    try {
      const r = await send();
      expect(r.status).toBe(426);
      expect(r.body.error).toMatchObject({ code: 'FORCE_UPDATE_REQUIRED', retryable: false });
      expect(await state()).toEqual(was);
      expect(was).toMatchObject({ processed: 0, kept: 0, files: 0, told: 0 });
    } finally {
      await h.owner.appVersion.update({
        where: { platform },
        data: { latestBuild: before.latestBuild, minimumSupportedBuild: before.minimumSupportedBuild },
      });
    }
    // after the update the same push, with the same ids, is handled as if it came for the first time
    const results = (await send().expect(200)).body.data.results as Res[];
    expect(results.map((r) => r.status)).toEqual(['ACCEPTED', 'CONFLICT']);
    expect(results[1]!.error?.details?.reason).toBe('HANDED_OVER');
    expect(await conflicts(lost.visitId)).toHaveLength(1);
    expect((await visit(w.visitId)).userId).toBe(F.first);
  });

  it('completed directly, a visit without planned work, and one planned for another day than the taker moved it to', async () => {
    const w = await planned({ item: false });
    await handOver(F.first, F.taker);
    // the new person's day was changed since
    await h.owner.visit.update({ where: { id: w.visitId }, data: { plannedDate: day(shift(F.A.today, 1)) } });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: F.tenantId } });
    const [r] = await push(first, [act(w.visitId, 'check_in', w.v, 30, POS)]);
    expect(r!.status).toBe('ACCEPTED');
    const v = await visit(w.visitId);
    expect(v).toMatchObject({ userId: F.first, planItemId: null });
    expect(v.plannedDate).toEqual(day(F.A.today));
    const marks = await h.owner.kpiDirtyMark.findMany({ where: { tenantId: F.tenantId } });
    expect(new Set(marks.map((m) => `${m.userId}|${m.date.toISOString().slice(0, 10)}`))).toEqual(
      new Set([`${F.first}|${F.A.today}`, `${F.taker}|${shift(F.A.today, 1)}`]),
    );
  });

  it('started or finished by the new person: conflict record, nothing overwritten, same answer again', async () => {
    const w = await planned();
    await handOver(F.first, F.taker);
    const [b1] = await push(taker, [act(w.visitId, 'check_in', await version(w.visitId), 0, POS)]);
    expect(b1!.status).toBe('ACCEPTED');
    const before = await visit(w.visitId);
    const op = act(w.visitId, 'check_in', w.v, 40, POS);
    const [r] = await push(first, [op]);
    const [k] = await conflicts(w.visitId);
    expect(r).toEqual({
      operationId: op.operationId,
      status: 'CONFLICT',
      error: {
        code: 'CONFLICT',
        message: expect.any(String) as string,
        details: {
          reason: 'HANDED_OVER',
          permanent: true,
          toUserId: F.taker,
          toUserName: 'Taker',
          handedOverAt: k!.handedOverAt.toISOString(),
          conflictId: k!.id,
        },
      },
    });
    expect(k).toMatchObject({
      cause: 'STARTED',
      submittedBy: F.first,
      heldBy: F.taker,
      handedOverBy: adminId,
      payload: POS,
    });
    expect(await visit(w.visitId)).toEqual(before);
    // finished: the same; and the first operation again gets the same answer and no second record
    const [b2] = await push(taker, [act(w.visitId, 'complete', b1!.serverVersion!, 0, { outcome: 'ORDER' })]);
    expect(b2!.status).toBe('ACCEPTED');
    expect(await push(first, [op])).toEqual([r]);
    expect(await push(first, [op])).toEqual([r]);
    // figures: refused work counts nowhere, it does not even ask for new figures
    const facts = async () => {
      await F.facts();
      const rows = await h.owner.kpiDailyFact.findMany({
        where: { tenantId: F.tenantId, date: day(F.A.today), edition: 'LIVE' },
        orderBy: { userId: 'asc' },
        select: {
          userId: true,
          plannedVisits: true,
          completedVisits: true,
          unplannedVisits: true,
          productiveVisits: true,
        },
      });
      return rows;
    };
    const figures = await facts();
    expect(figures.find((f) => f.userId === F.taker)).toMatchObject({ completedVisits: 1, unplannedVisits: 0 });
    // the work accepted in the first test
    expect(figures.find((f) => f.userId === F.first)).toMatchObject({ completedVisits: 1, unplannedVisits: 0 });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: F.tenantId } });
    const [r2] = await push(first, [
      act(w.visitId, 'complete', w.v, 20, { outcome: 'NO_ORDER', notes: 'closed early' }),
    ]);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: F.tenantId } })).toBe(0);
    expect(await facts()).toEqual(figures);
    expect(r2).toMatchObject({ status: 'CONFLICT', error: { details: { reason: 'HANDED_OVER' } } });
    expect((await conflicts(w.visitId)).map((x) => x.cause)).toEqual(['STARTED', 'STARTED']);
    expect((await visit(w.visitId)).outcome).toBe('ORDER');
    // somebody else sends the same operation id: nothing is told about the record
    const [f] = await push(taker, [op]);
    expect(f!.error?.details?.conflictId).toBeUndefined();
    expect(f!.status).not.toBe('ACCEPTED');
  });

  it('done after the hand-over, or with a clock that is too far off: conflict record', async () => {
    const w = await planned();
    await handOver(F.first, F.taker);
    const [late] = await push(first, [act(w.visitId, 'check_in', w.v, 0, POS)]);
    expect(late!.error?.details?.reason).toBe('HANDED_OVER');
    const [clock] = await push(first, [act(w.visitId, 'check_in', w.v, 300, POS)], ago(240));
    expect(clock!.error?.details?.reason).toBe('HANDED_OVER');
    const ks = await conflicts(w.visitId);
    expect(ks.map((k) => k.cause)).toEqual(['AFTER_HANDOVER', 'TIME_REFUSED']);
    expect(ks[0]!.workedAt).not.toBeNull();
    expect(ks[1]!.workedAt).toBeNull();
    expect((await visit(w.visitId)).userId).toBe(F.taker);
  });

  it('notes, "missed" and work the visit rules refuse are kept; the planned work stays with the new person', async () => {
    // notices of the tests before are out of the way
    await h.app.get(OutboxDispatcher).drain();
    const since = new Date();
    const w = await planned();
    await handOver(F.first, F.taker);
    const before = await visit(w.visitId);
    const [notes] = await push(first, [
      syncOp({
        entity: 'visit',
        entityId: w.visitId,
        op: 'UPDATE',
        baseVersion: w.v,
        clientTime: ago(30),
        payload: { notes: 'call first' },
      }),
    ]);
    const [missed] = await push(first, [act(w.visitId, 'mark_missed', w.v, 30, { missedReason: 'CLOSED' })]);
    const [stale] = await push(first, [act(w.visitId, 'check_in', w.v - 1, 30, POS)]);
    await h.owner.tenant.update({
      where: { id: F.tenantId },
      data: {
        policyDefaults: {
          visit: { requireAttendance: true, minDurationMin: 0, photoRequired: false },
          planning: { maxVisitsPerDay: 60 },
        } as never,
      },
    });
    const [rules] = await push(first, [act(w.visitId, 'check_in', w.v, 30, POS)]);
    await h.owner.tenant.update({
      where: { id: F.tenantId },
      data: {
        policyDefaults: {
          visit: { requireAttendance: false, minDurationMin: 0, photoRequired: false },
          planning: { maxVisitsPerDay: 60 },
        } as never,
      },
    });
    for (const r of [notes, missed, stale, rules]) expect(r!.error?.details?.reason).toBe('HANDED_OVER');
    const ks = await conflicts(w.visitId);
    expect(ks.map((k) => [k.cause, (k.refusal as { reason: string }).reason])).toEqual([
      ['NOT_ACCEPTED', 'NO_WORK_STARTED'],
      ['NOT_ACCEPTED', 'NO_WORK_STARTED'],
      ['NOT_ACCEPTED', 'VERSION_CONFLICT'],
      ['NOT_ACCEPTED', 'ATTENDANCE_REQUIRED'],
    ]);
    expect(ks[0]!.payload).toEqual({ notes: 'call first' });
    expect(await visit(w.visitId)).toEqual(before);
    expect((await items(w.visitId)).filter((i) => i.userId === F.taker).map((i) => i.state)).toEqual(['PLANNED']);
    // four refusals, one notice each (once per hand-over)
    const told = await requests('visit.handover_conflict', w.visitId);
    expect(new Set(told.map((t) => t.dedupeKey)).size).toBe(1);
    expect(new Set(told.flatMap((t) => t.recipients))).toEqual(new Set([F.first, F.taker]));
    await h.app.get(OutboxDispatcher).drain();
    const rows = await h.owner.notification.findMany({
      where: { tenantId: F.tenantId, templateKey: 'visit.handover_conflict', createdAt: { gte: since } },
    });
    expect(rows.map((n) => n.userId).sort()).toEqual([F.first, F.taker].sort());
  });

  it('handed on once more (A to B to C): the first person still gets it back; B, who never started, does not', async () => {
    const w = await planned();
    await handOver(F.first, F.taker);
    const bVersion = await version(w.visitId);
    await handOver(F.taker, F.third);
    const [b] = await push(taker, [act(w.visitId, 'check_in', bVersion, 0, POS)]);
    expect(b!.error?.details).toMatchObject({ reason: 'HANDED_OVER', toUserId: F.third });
    const [r] = await push(first, [act(w.visitId, 'check_in', w.v, 40, POS)]);
    expect(r!.status).toBe('ACCEPTED');
    expect(await visit(w.visitId)).toMatchObject({ userId: F.first, planItemId: w.dayItemId });
    const recs = await h.owner.carryForwardRecord.findMany({ where: { fromVisitId: w.visitId } });
    expect(recs.length).toBe(2);
    expect(recs.every((x) => x.closedAt)).toBe(true);
    expect((await items(w.visitId)).filter((i) => i.state === 'PLANNED').map((i) => i.userId)).toEqual([
      F.first,
      F.first,
    ]);
    // C's phone had started offline in the meantime: the visit is the first person's now
    const [c] = await push(third, [act(w.visitId, 'check_in', bVersion + 2, 0, POS)]);
    expect(c!.error?.details).toMatchObject({ reason: 'HANDED_OVER', toUserId: F.first });
  });

  it('both check-ins at the same moment: exactly one wins, the other is kept — both orders', async () => {
    const wins = new Set<string>();
    for (const order of ['first', 'taker', 'both', 'both', 'both', 'both']) {
      const w = await planned();
      await handOver(F.first, F.taker);
      const a = () => push(first, [act(w.visitId, 'check_in', w.v, 40, POS)]);
      const v = await version(w.visitId);
      const b = () => push(taker, [act(w.visitId, 'check_in', v, 0, POS)]);
      let ra: Res[];
      let rb: Res[];
      if (order === 'both') [ra, rb] = await Promise.all([a(), b()]);
      else if (order === 'first') {
        ra = await a();
        rb = await b();
      } else {
        rb = await b();
        ra = await a();
      }
      const [x, y] = [ra[0]!, rb[0]!];
      expect([x.status, y.status].sort()).toEqual(['ACCEPTED', 'CONFLICT']);
      const winner = x.status === 'ACCEPTED' ? F.first : F.taker;
      const loser = x.status === 'ACCEPTED' ? y : x;
      expect(loser.error?.details).toMatchObject({ reason: 'HANDED_OVER', toUserId: winner });
      expect((await visit(w.visitId)).userId).toBe(winner);
      expect((await conflicts(w.visitId)).map((k) => k.cause)).toEqual(['STARTED']);
      if (order !== 'both') expect(winner).toBe(order === 'first' ? F.first : F.taker);
      wins.add(winner);
    }
    expect(wins.size).toBe(2);
  });

  it("the first person's check-in is saved between two looks of the new person's check-in: kept, not out of scope", async () => {
    const w = await planned();
    await handOver(F.first, F.taker);
    const v = await version(w.visitId);
    // the new person's check-in has read the visit as its own; before it reads again, the first one is saved
    let earlier: Res[] = [];
    const read = PrismaSyncStore.prototype.loadWorkflow;
    const spy = vi.spyOn(PrismaSyncStore.prototype, 'loadWorkflow').mockImplementationOnce(async function (
      this: PrismaSyncStore,
      ...args
    ) {
      earlier = await push(first, [act(w.visitId, 'check_in', w.v, 40, POS)]);
      return read.apply(this, args);
    });
    let late: Res[];
    try {
      late = await push(taker, [act(w.visitId, 'check_in', v, 0, POS)]);
    } finally {
      spy.mockRestore();
    }
    expect(earlier[0]!.status).toBe('ACCEPTED');
    expect(late[0]).toMatchObject({
      status: 'CONFLICT',
      error: { details: { reason: 'HANDED_OVER', toUserId: F.first } },
    });
    expect((await conflicts(w.visitId)).map((k) => [k.submittedBy, k.cause])).toEqual([[F.taker, 'STARTED']]);
    expect((await visit(w.visitId)).userId).toBe(F.first);
  });

  it('the hand-over waits for the check-in, or the check-in for the hand-over: decided on what was saved first', async () => {
    const w = await planned();
    // the check-in reaches the visit while the hand-over holds it
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const held = h.owner.$transaction(
      async (tx) => {
        await tx.$executeRaw`UPDATE visits SET user_id = ${F.taker}::uuid, version = version + 1 WHERE id = ${w.visitId}::uuid`;
        await tx.visitEvent.create({
          data: {
            tenantId: F.tenantId,
            visitId: w.visitId,
            kind: 'HANDED_OVER',
            at: new Date(),
            actorUserId: adminId,
            source: 'WEB',
            data: {
              fromUserId: F.first,
              toUserId: F.taker,
              version: w.v,
              plannedDate: F.A.today,
              planItemId: w.dayItemId,
            },
          },
        });
        await gate;
      },
      { timeout: 20_000 },
    );
    await new Promise((r) => setTimeout(r, 200));
    const p = push(first, [act(w.visitId, 'check_in', w.v, 40, POS)]);
    await new Promise((r) => setTimeout(r, 1500));
    release();
    await held;
    const [r] = await p;
    expect(r!.error).toBeUndefined();
    expect(r!.status).toBe('ACCEPTED');
    expect((await visit(w.visitId)).userId).toBe(F.first);
  });

  it('who sees what: the two people, their manager, others, another organization', async () => {
    const w = await planned();
    await handOver(F.first, F.taker);
    await push(taker, [act(w.visitId, 'check_in', await version(w.visitId), 0, POS)]);
    await push(first, [act(w.visitId, 'check_in', w.v, 40, { ...POS, notes: 'gate 2' })]);
    const [k] = await conflicts(w.visitId);
    const a = (await mine(first)).find((x) => x.id === k!.id)!;
    expect(a).toMatchObject({ payload: { ...POS, notes: 'gate 2' }, payloadHidden: false });
    const b = (await mine(taker)).find((x) => x.id === k!.id)!;
    expect(b).toMatchObject({ payload: null, payloadHidden: true, files: [], heldBy: { id: F.taker } });
    expect((await mine(third)).some((x) => x.id === k!.id)).toBe(false);
    const seen = await h.owner.locationAccessAudit.count({ where: { tenantId: F.tenantId, subjectUserId: F.first } });
    const [m] = await adminList(`visitId=${w.visitId}`);
    expect(m).toMatchObject({ id: k!.id, payload: { ...POS, notes: 'gate 2' }, cause: 'STARTED' });
    expect(m!.handedOverBy).toMatchObject({ id: adminId });
    expect(await h.owner.locationAccessAudit.count({ where: { tenantId: F.tenantId, subjectUserId: F.first } })).toBe(
      seen + 1,
    );
    expect((await adminList(`userId=${F.taker}&from=${F.A.today}&to=${F.A.today}`)).length).toBeGreaterThan(0);
    expect(await adminList(`userId=${F.third}&visitId=${w.visitId}`)).toEqual([]);
    expect(await adminList(`visitId=${w.visitId}&from=${shift(F.A.today, 1)}`)).toEqual([]);
    // the new person as a manager with web access: the record, not its content
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: F.tenantId, key: 'ORG_ADMIN' } });
    const adminRole = await h.owner.userRole.create({
      data: { tenantId: F.tenantId, userId: F.taker, roleId: role.id } as never,
    });
    await h.owner.visitHandoverConflict.update({ where: { id: k!.id }, data: { heldBy: adminId } });
    const [own] = await adminList(`visitId=${w.visitId}`);
    expect(own).toMatchObject({ payload: null, payloadHidden: true });
    await h.owner.visitHandoverConflict.update({ where: { id: k!.id }, data: { heldBy: F.taker } });
    await h.owner.userRole.delete({ where: { id: (adminRole as { id: string }).id } });
    // a phone session cannot read the web route; another organization finds nothing
    await h.http().get(`${api}/admin/visits/handover-conflicts`).set(first.headers).expect(403);
    const other = await handoverFixture(h, 'P11HOF2');
    const foreign = await webLogin(h, other.A.code, other.A.adminEmail, DEMO_PASSWORD);
    expect(await adminList(`visitId=${w.visitId}`, foreign)).toEqual([]);
  });

  it('the table: row security forced, the API only adds and removes positions, the owner role can erase', async () => {
    const [t] = await h.owner.$queryRaw<{ on: boolean; force: boolean }[]>`
      SELECT relrowsecurity AS on, relforcerowsecurity AS force FROM pg_class WHERE relname = 'visit_handover_conflicts'`;
    expect(t).toEqual({ on: true, force: true });
    const prisma = h.app.get(PrismaService);
    const k = await h.owner.visitHandoverConflict.findFirstOrThrow({ where: { tenantId: F.tenantId } });
    expect(await prisma.withTenant(randomUUID(), (tx) => tx.visitHandoverConflict.count())).toBe(0);
    for (const sql of [
      `DELETE FROM visit_handover_conflicts WHERE id = '${k.id}'`,
      `UPDATE visit_handover_conflicts SET cause = 'STARTED' WHERE id = '${k.id}'`,
    ])
      await expect(prisma.withTenant(F.tenantId, (tx) => tx.$executeRawUnsafe(sql))).rejects.toThrow(
        /permission denied/,
      );
    // retention: positions go after gps.rawRetentionDays, the rest stays
    const cleared = await h.owner.visitHandoverConflict.create({
      data: {
        tenantId: F.tenantId,
        visitId: k.visitId,
        operationId: randomUUID(),
        submittedBy: F.first,
        heldBy: F.taker,
        handedOverAt: k.handedOverAt,
        plannedDate: k.plannedDate,
        cause: 'STARTED',
        op: 'ACTION',
        action: 'complete',
        clientTime: new Date(Date.now() - 100 * 86_400_000),
        workedAt: new Date(Date.now() - 100 * 86_400_000),
        payload: { ...POS, accuracyM: 12, notes: 'x', form: { values: { spot: { ...POS, accuracy: 3 }, qty: 4 } } },
      },
    });
    const run = () =>
      prisma.withTenant(F.tenantId, (tx) => h.app.get(VisitHandoverService).retention(tx, F.tenantId, F.A.today));
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    const after = await h.owner.visitHandoverConflict.findUniqueOrThrow({ where: { id: cleared.id } });
    expect(after.payload).toEqual({ notes: 'x', form: { values: { spot: {}, qty: 4 } } });
    expect(after.positionsRemovedAt).not.toBeNull();
    expect((await h.owner.visitHandoverConflict.findUniqueOrThrow({ where: { id: k.id } })).payload).toEqual(k.payload);
    await h.owner.visitHandoverConflict.delete({ where: { id: cleared.id } });
  });

  describe('photos and signature of refused work', () => {
    const file = async (s: Session, id: string, visitId: string | null, body: Buffer, purpose = 'VISIT_PHOTO') =>
      h
        .http()
        .post(`${api}/files/presign-upload`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send({
          fileId: id,
          purpose,
          mime: 'image/jpeg',
          sizeBytes: body.length,
          sha256: sha256(body),
          ...(visitId ? { parent: { type: 'visit', id: visitId } } : {}),
        });
    const put = async (r: { body: { data?: unknown } }, body: Buffer) => {
      const t = r.body.data as { url: string; headers: Record<string, string> };
      const u = new URL(t.url, 'http://x');
      await h
        .http()
        .put(u.pathname + u.search)
        .set(t.headers)
        .send(body);
    };
    const complete = (s: Session, id: string, body: Buffer) =>
      h
        .http()
        .post(`${api}/files/${id}/complete`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send({ sha256: sha256(body) });
    const photo = () => Buffer.concat([plainJpeg(), Buffer.from(randomUUID())]);

    it('uploaded before and after the push: with the record, hidden like the payload, never an orphan', async () => {
      const w = await planned();
      const [before, after, sign, unnamed] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const [b1, b2, b3] = [photo(), photo(), photo()];
      // before the hand-over: the visit was the first person's
      const t1 = await file(first, before, w.visitId, b1);
      expect(t1.status).toBeLessThan(300);
      await put(t1, b1);
      expect((await complete(first, before, b1)).body.data).toMatchObject({ status: 'READY' });
      await handOver(F.first, F.taker);
      await push(taker, [act(w.visitId, 'check_in', await version(w.visitId), 0, POS)]);
      // not yet: the visit is not theirs, and nothing names the file
      expect((await file(first, after, w.visitId, b2)).status).toBe(404);
      const [r] = await push(first, [
        act(w.visitId, 'complete', w.v, 20, { outcome: 'ORDER', photoFileIds: [before, after], signatureFileId: sign }),
      ]);
      expect(r!.error?.details?.reason).toBe('HANDED_OVER');
      const id = r!.error!.details!.conflictId as string;
      const parent = async (f: string) => {
        const m = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: f } });
        return [m.parentType, m.parentId, m.status];
      };
      expect(await parent(before)).toEqual(['visit_handover_conflict', id, 'READY']);
      expect(await parent(after)).toEqual(['visit_handover_conflict', id, 'PENDING_UPLOAD']);
      // after the push: register, upload, confirm with the visit as parent, twice the same
      for (const [f, body, purpose] of [
        [after, b2, 'VISIT_PHOTO'],
        [sign, b3, 'VISIT_SIGNATURE'],
      ] as const) {
        for (let i = 0; i < 2; i++) {
          const t = await file(first, f, w.visitId, body, purpose);
          expect(t.status).toBeLessThan(300);
          await put(t, body);
          expect((await complete(first, f, body)).body.data).toMatchObject({ status: 'READY' });
        }
        expect(await parent(f)).toEqual(['visit_handover_conflict', id, 'READY']);
      }
      // a file nobody named: refused as before
      expect((await file(first, unnamed, w.visitId, b2)).status).toBe(404);
      expect(await h.owner.fileMetadata.count({ where: { id: unnamed } })).toBe(0);
      // a file of somebody else's record, also with the right visit
      const theirs = await file(taker, after, w.visitId, b2);
      expect(theirs.status).toBe(403);
      expect(theirs.body.error.details).toMatchObject({ reason: 'FILE_NOT_OWNED' });
      expect((await file(third, after, w.visitId, b2)).status).toBe(404);
      // hidden like the payload; the visit itself has no evidence from it
      const down = (s: { headers: Record<string, string> }, f: string) =>
        h
          .http()
          .post(`${api}/files/${f}/presign-download`)
          .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
          .send({});
      expect((await down(taker, before)).status).toBe(404);
      expect((await down(first, before)).status).toBeLessThan(300);
      expect((await down(admin, before)).status).toBeLessThan(300);
      expect(await h.owner.fileMetadata.count({ where: { parentType: 'visit', parentId: w.visitId } })).toBe(0);
      const [m] = await adminList(`visitId=${w.visitId}`);
      expect(m!.files.map((f) => f.id).sort()).toEqual([before, after, sign].sort());
      expect((await mine(taker)).find((x) => x.id === id)!.files).toEqual([]);
      // the same push again changes nothing
      expect((await conflicts(w.visitId)).length).toBe(1);
    });

    it('the visit went back to the first person: the usual way', async () => {
      const w = await planned();
      await handOver(F.first, F.taker);
      const [f, body] = [randomUUID(), photo()];
      const [r1] = await push(first, [act(w.visitId, 'check_in', w.v, 40, POS)]);
      const [r2] = await push(first, [
        act(w.visitId, 'complete', r1!.serverVersion!, 20, { outcome: 'ORDER', photoFileIds: [f] }),
      ]);
      expect(r2!.status).toBe('ACCEPTED');
      const t = await file(first, f, w.visitId, body);
      expect(t.status).toBeLessThan(300);
      await put(t, body);
      expect((await complete(first, f, body)).body.data).toMatchObject({
        status: 'READY',
        parent: { type: 'visit', id: w.visitId },
      });
    });
  });

  it('the new person has no weekly plan, or only a draft of the day: the work goes back whole', async () => {
    for (const draft of [false, true]) {
      const f = await handoverFixture(h, draft ? 'P11HOFD' : 'P11HOFW', { thisWeek: true });
      const inTenant = <X>(fn: (g: PlanGenerationService, tx: Tx) => Promise<X>) =>
        h.app.get(PrismaService).withTenant(f.tenantId, (tx) => fn(h.app.get(PlanGenerationService), tx));
      const generate = (u: string) => inTenant((g, tx) => g.generateDailyIn(tx, f.tenantId, f.A.today, [u], null));
      const publish = (u: string) =>
        inTenant((g, tx) => g.publishDailyIn(tx, f.tenantId, f.A.today, { ownerIds: [u] }, null));
      const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, f.A.today, f.customers[0]!);
      if (draft) {
        await f.plan(f.taker, 'WEEK', f.mon);
        await generate(f.first);
      }
      const { version: v0 } = await visit(w.visitId);
      await f.handOver(f.first, f.taker).expect(200);
      if (draft) await generate(f.taker);
      const phone = await login(h, f.A.code, '9876543210');
      // one operation of a record at a time, the next on the version the server answered (as the phone's queue does)
      const [r1] = await push(phone, [act(w.visitId, 'check_in', v0, 40, POS)]);
      const [r2] = await push(phone, [act(w.visitId, 'complete', r1!.serverVersion!, 20, { outcome: 'ORDER' })]);
      expect([r1!.error, r2!.error]).toEqual([undefined, undefined]);
      expect([r1!.status, r2!.status]).toEqual(['ACCEPTED', 'ACCEPTED']);
      if (!draft) await f.plan(f.taker, 'WEEK', f.mon);
      await inTenant((g, tx) => g.absorbWaitingIn(tx, f.tenantId, null, null, null));
      for (const u of [f.first, f.taker]) {
        await generate(u);
        await publish(u);
      }
      const all = await h.owner.visit.findMany({ where: { tenantId: f.tenantId, deletedAt: null } });
      expect(all.map((x) => [x.id, x.userId, x.status])).toEqual([[w.visitId, f.first, 'COMPLETED']]);
      const its = await h.owner.planItem.findMany({ where: { tenantId: f.tenantId, deletedAt: null } });
      const of = (u: string) => its.filter((i) => i.userId === u).map((i) => i.state);
      expect(of(f.first)).toEqual(draft ? ['EXECUTED', 'EXECUTED'] : ['EXECUTED']);
      expect(of(f.taker)).toEqual(draft ? ['CANCELLED', 'CANCELLED'] : []);
      expect(await h.owner.carryForwardRecord.count({ where: { tenantId: f.tenantId, closedAt: null } })).toBe(0);
    }
  });

  describe('security audit of 1ab8f41', () => {
    const raw = (s: Session, ops: object[], extra: object = { deviceTime: new Date().toISOString() }) =>
      h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send({ ...extra, operations: ops });
    const at = (op: object, time: number) => ({ ...op, clientTime: new Date(time).toISOString() });
    const causes = async (visitId: string) => (await conflicts(visitId)).map((k) => k.cause);
    const holder = async (visitId: string) => (await visit(visitId)).userId;
    const taken = async (w: { visitId: string }) =>
      push(taker, [act(w.visitId, 'check_in', await version(w.visitId), 0, POS)]);
    const fileRow = (id: string, owner: string, parent: [string, string] | null, tenantId = F.tenantId) =>
      h.owner.fileMetadata.create({
        data: {
          id,
          tenantId,
          purpose: 'VISIT_PHOTO',
          ownerUserId: owner,
          parentType: parent?.[0] ?? null,
          parentId: parent?.[1] ?? null,
          storageKey: `t/${id}`,
          status: 'READY',
          mime: 'image/jpeg',
          sizeBytes: 3,
          sha256: sha256(Buffer.from(id)),
          captureLat: POS.lat,
          captureLng: POS.lng,
          exif: { takenAt: null, ...POS },
        } as never,
      });
    const down = async (s: { headers: Record<string, string> }, f: string) =>
      (
        await h
          .http()
          .post(`${api}/files/${f}/presign-download`)
          .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
          .send({})
      ).status;

    describe('the time of the work', () => {
      it('once work of after the hand-over was sent, an earlier time does not bring the visit back', async () => {
        const w = await planned();
        await handOver(F.first, F.taker);
        const [r] = await push(first, [act(w.visitId, 'check_in', w.v, 0, POS)]);
        const handedOver = Date.parse(r!.error?.details?.handedOverAt as string);
        await push(first, [at(act(w.visitId, 'check_in', w.v, 0, POS), handedOver - 60_000)]);
        expect(await causes(w.visitId)).toEqual(['AFTER_HANDOVER', 'AFTER_HANDOVER']);
        expect(await holder(w.visitId)).toBe(F.taker);
        // both at the same moment: whatever comes first, the later work is on record before the earlier is decided
        const w2 = await planned();
        await handOver(F.first, F.taker);
        const [late] = await Promise.all([
          push(first, [act(w2.visitId, 'check_in', w2.v, 0, POS)]),
          push(first, [act(w2.visitId, 'check_in', w2.v, 30, POS)]),
        ]);
        const back = (await holder(w2.visitId)) === F.first;
        if (!back) expect(await causes(w2.visitId)).toEqual(['AFTER_HANDOVER', 'AFTER_HANDOVER']);
        else expect(late[0]!.error).toBeDefined();
      });

      it('without the time of the phone, nothing proves when the work was done', async () => {
        const w = await planned();
        await handOver(F.first, F.taker);
        await raw(first, [act(w.visitId, 'check_in', w.v, 300, POS)], {}).expect(200);
        const [k] = await conflicts(w.visitId);
        expect([k!.cause, k!.workedAt, await holder(w.visitId)]).toEqual(['TIME_REFUSED', null, F.taker]);
      });

      it('before the visit existed, or before the person had it: refused; the clock tolerance counts', async () => {
        const w = await planned();
        const born = Date.now() - 3_600_000;
        await h.owner.visit.update({ where: { id: w.visitId }, data: { createdAt: new Date(born) } });
        await handOver(F.first, F.taker);
        await push(first, [act(w.visitId, 'check_in', w.v, 60 * 24 * 40, POS)]);
        await push(first, [at(act(w.visitId, 'check_in', w.v, 0, POS), born - 11 * 60_000)]);
        expect(await causes(w.visitId)).toEqual(['TIME_REFUSED', 'TIME_REFUSED']);
        expect(await holder(w.visitId)).toBe(F.taker);
        // refused for its time once: a time that fits does not bring it back any more
        await push(first, [at(act(w.visitId, 'check_in', w.v, 0, POS), born + 60_000)]);
        expect(await causes(w.visitId)).toEqual(['TIME_REFUSED', 'TIME_REFUSED', 'TIME_REFUSED']);
        expect(await holder(w.visitId)).toBe(F.taker);
        // inside the tolerance of the clock check (10 minutes)
        const w2 = await planned();
        await h.owner.visit.update({ where: { id: w2.visitId }, data: { createdAt: new Date(born) } });
        await handOver(F.first, F.taker);
        const [r] = await push(first, [at(act(w2.visitId, 'check_in', w2.v, 0, POS), born - 9 * 60_000)]);
        expect([r!.status, await holder(w2.visitId)]).toEqual(['ACCEPTED', F.first]);
      });

      it('A to B to A to B: a time when B had it the first time is refused', async () => {
        const w = await planned();
        await handOver(F.first, F.taker);
        await handOver(F.taker, F.first);
        const v = await version(w.visitId);
        await handOver(F.first, F.taker);
        await push(first, [act(w.visitId, 'check_in', v, 40, POS)]);
        expect([await causes(w.visitId), await holder(w.visitId)]).toEqual([['TIME_REFUSED'], F.taker]);
      });

      it('created on the phone without a connection: work of before it reached the server counts', async () => {
        const id = randomUUID();
        const customerId = F.customers[next++]!;
        const created = syncOp({
          entity: 'visit',
          entityId: id,
          op: 'CREATE',
          baseVersion: null,
          clientTime: ago(120),
          payload: { customerId, plannedDate: F.A.today },
        });
        const [c] = await push(first, [created]);
        expect(c!.status).toBe('ACCEPTED');
        customerOf.set(id, customerId);
        await handOver(F.first, F.taker);
        const [r] = await push(first, [act(id, 'check_in', c!.serverVersion!, 90, POS)]);
        expect([r!.status, await holder(id)]).toEqual(['ACCEPTED', F.first]);
      });

      it('notes first, then the check-in: the check-in still brings it back', async () => {
        const w = await planned();
        await handOver(F.first, F.taker);
        const notes = syncOp({
          entity: 'visit',
          entityId: w.visitId,
          op: 'UPDATE',
          baseVersion: w.v,
          clientTime: ago(50),
          payload: { notes: 'n' },
        });
        await push(first, [notes, act(w.visitId, 'check_in', w.v, 40, POS)]);
        expect(await holder(w.visitId)).toBe(F.first);
      });
    });

    describe('what is stored', () => {
      it.each([
        [
          'malformed file ids',
          { photoFileIds: ['-'.repeat(36)], outcome: 'ORDER' },
          { photoFileIds: [], outcome: 'ORDER' },
        ],
        ['a NUL character in a text', { notes: 'a\u0000b' }, { notes: 'ab' }],
        ['a NUL character in a name', { ['x\u0000']: 1, notes: 'n' }, { notes: 'n' }],
        ['half a character', { notes: 'a\ud800b' }, { notes: 'a\ufffdb' }],
        ['other values as ids', { photoFileIds: ['x', 5, null], signatureFileId: {} }, { photoFileIds: [] }],
        [
          'a form version too large',
          { form: { formKey: 'visit', formVersion: 1e12, values: 7 }, notes: 'n' },
          { notes: 'n' },
        ],
        ['deep nesting', { a: JSON.parse('['.repeat(3000) + ']'.repeat(3000)), notes: 'n' }, { notes: 'n' }],
        ['deep own fields', { customData: { a: JSON.parse('['.repeat(3000) + ']'.repeat(3000)) } }, { customData: {} }],
        ['a text too long', { notes: 'x'.repeat(5000) }, { notes: 'x'.repeat(2000) }],
        [
          'positions as text and under other names',
          { ...POS, checkInLat: '19.9975', checkOutLat: 19.9975, latitude: 19.9975, gps: '19.9975,73.7898' },
          { ...POS },
        ],
      ])('%s: a record, with what can be read', async (_name, payload, stored) => {
        const w = await planned();
        await handOver(F.first, F.taker);
        await taken(w);
        const res = await raw(first, [act(w.visitId, 'complete', w.v, 40, payload)]).expect(200);
        expect(res.body.data.results[0].error.details.reason).toBe('HANDED_OVER');
        const ks = await conflicts(w.visitId);
        expect(ks.map((k) => k.payload)).toEqual([stored]);
      });

      it('an action name or a value the database cannot store, before the hand-over: a record too', async () => {
        const w = await planned();
        await handOver(F.first, F.taker);
        const res = await raw(first, [
          act(w.visitId, 'check\u0000in', w.v, 40, POS),
          act(w.visitId, 'check_in', w.v, 40, { ...POS, notes: 'a\u0000b' }),
        ]).expect(200);
        expect((res.body.data.results as Res[]).map((r) => r.error?.details?.reason)).toEqual([
          'HANDED_OVER',
          'HANDED_OVER',
        ]);
        const ks = await conflicts(w.visitId);
        expect(ks.map((k) => [k.cause, k.action])).toEqual([
          ['NOT_ACCEPTED', 'checkin'],
          ['NOT_ACCEPTED', 'check_in'],
        ]);
        expect(ks[1]!.refusal).toMatchObject({ code: 'VALIDATION_FAILED' });
        expect(await holder(w.visitId)).toBe(F.taker);
      });

      it('no more file ids than an action may name', async () => {
        const w = await planned();
        await handOver(F.first, F.taker);
        const before = await h.owner.fileMetadata.count({ where: { tenantId: F.tenantId } });
        const many = Array.from({ length: 5000 }, () => randomUUID());
        await raw(first, [act(w.visitId, 'check_in', w.v, 0, { photoFileIds: many })]).expect(200);
        expect((await h.owner.fileMetadata.count({ where: { tenantId: F.tenantId } })) - before).toBe(10);
        const [k] = await conflicts(w.visitId);
        expect((k!.payload as { photoFileIds: string[] }).photoFileIds).toEqual(many.slice(0, 10));
      });

      it('files of others stay where they are; a file named twice is with the first record, the second says so', async () => {
        const [w, w2] = [await planned(), await planned()];
        const G = await handoverFixture(h, 'P11HOF3', { customers: 1 });
        const [theirs, elsewhere, foreign, free] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        await fileRow(theirs, F.taker, null);
        await fileRow(elsewhere, F.first, ['visit', w2.visitId]);
        await fileRow(foreign, G.first, null, G.tenantId);
        await fileRow(free, F.first, null);
        await handOver(F.first, F.taker);
        await taken(w);
        const send = async (min: number, list: string[]) =>
          (await push(first, [act(w.visitId, 'complete', w.v, min, { photoFileIds: list })]))[0]!.error!.details!
            .conflictId as string;
        const id = await send(40, [theirs, elsewhere, foreign, free]);
        const rows = await h.owner.fileMetadata.findMany({
          where: { id: { in: [theirs, elsewhere, foreign, free] } },
        });
        const parent = (x: string) => rows.find((f) => f.id === x)!.parentId;
        expect([theirs, elsewhere, foreign, free].map(parent)).toEqual([null, w2.visitId, null, id]);
        const second = await send(39, [free]);
        const list = await mine(first);
        const of = (x: string) => list.find((k) => k.id === x)!;
        expect([of(id).files.map((f) => f.id), of(id).otherFiles]).toEqual([[free], []]);
        expect([of(second).files, of(second).otherFiles]).toEqual([[], [{ fileId: free, conflictId: id }]]);
        expect((await mine(taker)).find((k) => k.id === second)!.otherFiles).toEqual([]);
      });

      it('retention takes the positions of the files too, also of one that came later; a deleted record takes its files', async () => {
        const w = await planned();
        const [f, late] = [randomUUID(), randomUUID()];
        await fileRow(f, F.first, null);
        await handOver(F.first, F.taker);
        await taken(w);
        await push(first, [act(w.visitId, 'complete', w.v, 40, { ...POS, photoFileIds: [f] })]);
        const old = new Date(Date.now() - 100 * 86_400_000);
        const [k] = await conflicts(w.visitId);
        await h.owner.visitHandoverConflict.update({
          where: { id: k!.id },
          data: { workedAt: old, createdAt: old },
        });
        const run = () =>
          h.app
            .get(PrismaService)
            .withTenant(F.tenantId, (tx) => h.app.get(VisitHandoverService).retention(tx, F.tenantId, F.A.today));
        const shown = async () => {
          const x = (await mine(first)).find((c) => c.id === k!.id)! as unknown as {
            positionsRemoved: boolean;
            files: { id: string; exif: unknown }[];
          };
          return [x.positionsRemoved, ...x.files.map((y) => y.exif)];
        };
        expect(await shown()).toEqual([false, { takenAt: null, ...POS }]);
        expect(await run()).toBe(1);
        const none = { takenAt: null, lat: null, lng: null };
        expect(await shown()).toEqual([true, none]);
        expect((await conflicts(w.visitId))[0]!.payload).toEqual({ photoFileIds: [f] });
        await fileRow(late, F.first, ['visit_handover_conflict', k!.id]);
        expect(await shown()).toEqual([true, none, none]);
        expect([await run(), await run()]).toEqual([1, 0]);
        expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: late } })).toMatchObject({
          captureLat: null,
          captureLng: null,
          exif: none,
        });
        await h.owner.visitHandoverConflict.delete({ where: { id: k!.id } });
        const gone = await h.owner.fileMetadata.findMany({ where: { id: { in: [f, late] } } });
        expect(gone.map((x) => [x.status, x.deletedAt !== null, x.exif])).toEqual([
          ['DELETED', true, null],
          ['DELETED', true, null],
        ]);
      });
    });

    describe('who reads what was sent', () => {
      const otherTeam = async (f: HandoverFixture, adm: WebSession, code: string, userId: string) => {
        const root = await h.owner.hierarchyNode.findFirstOrThrow({
          where: { tenantId: f.tenantId, treeKey: 'ORG_REPORTING', parentId: null },
        });
        const node = await h
          .http()
          .post(`${api}/admin/hierarchy/nodes`)
          .set({ ...adm.headers, 'Idempotency-Key': randomUUID() })
          .send({ treeKey: 'ORG_REPORTING', parentId: root.id, code, name: 'Other', reason: 'test' })
          .expect(200);
        await placeOn(h, adm.headers, userId, node.body.data.id as string);
      };
      const setup = async (code: string) => {
        const f = await handoverFixture(h, code, { customers: 1 });
        const w = await f.work(await f.plan(f.first, 'WEEK', f.mon), f.first, f.A.today, f.customers[0]!);
        const phone = await login(h, f.A.code);
        const adm = await webLogin(h, f.A.code, f.A.adminEmail, DEMO_PASSWORD);
        const v = await version(w.visitId);
        const photo = randomUUID();
        await f.handOver(f.first, f.taker).expect(200);
        await new Promise((r) => setTimeout(r, 5));
        const [r] = await push(phone, [
          act(w.visitId, 'check_in', v, 0, { ...POS, notes: 'secret', photoFileIds: [photo] }),
        ]);
        await h.owner.fileMetadata.update({
          where: { id: photo },
          data: { status: 'READY', mime: 'image/jpeg', sizeBytes: 3, sha256: sha256(Buffer.from(photo)) },
        });
        return { f, w, phone, adm, photo, id: r!.error!.details!.conflictId as string };
      };

      it('not a colleague on the visit, not the next one who gets it: neither the content nor the files', async () => {
        const { f, w, phone, adm, photo, id } = await setup('P11HOF4');
        const next3 = await login(h, f.A.code, f.mobiles.third);
        const b = await login(h, f.A.code, f.mobiles.taker);
        const joint = await h.owner.visitParticipant.create({
          data: {
            tenantId: f.tenantId,
            visitId: w.visitId,
            userId: f.third,
            role: 'JOINT',
            joinedAt: new Date(),
          } as never,
        });
        expect(await down(next3, photo)).toBe(404);
        await h.owner.visitParticipant.delete({ where: { id: (joint as { id: string }).id } });
        await f.handOver(f.taker, f.third).expect(200);
        expect(await holder(w.visitId)).toBe(f.third);
        expect([await down(next3, photo), await down(b, photo)]).toEqual([404, 404]);
        expect([await down(phone, photo), await down(adm, photo)]).toEqual([200, 200]);
        // in the phone's list: the two people of the record only
        expect((await mine(next3)).map((k) => k.id)).toEqual([]);
        expect(await mine(b)).toMatchObject([{ id, payload: null, payloadHidden: true, files: [], otherFiles: [] }]);
      });

      it('the manager of the sender reads it, wherever the visit is; the manager of the other one does not', async () => {
        const x = await setup('P11HOF5');
        const mgr = await webLogin(h, x.f.A.code, '9876543211');
        await otherTeam(x.f, x.adm, 'HOX', x.f.taker);
        const [a] = await adminList(`visitId=${x.w.visitId}`, mgr);
        expect(a).toMatchObject({ id: x.id, payloadHidden: false, payload: { notes: 'secret' } });
        expect(await down(mgr, x.photo)).toBe(200);

        const y = await setup('P11HOF6');
        const mgr2 = await webLogin(h, y.f.A.code, '9876543211');
        await otherTeam(y.f, y.adm, 'HOY', y.f.first);
        const [b] = await adminList(`visitId=${y.w.visitId}`, mgr2);
        expect(b).toMatchObject({ id: y.id, payload: null, payloadHidden: true, files: [] });
        expect(await down(mgr2, y.photo)).toBe(404);
      });

      it('the day of the plan is the one of the person who sent the work, in the list and in the notice', async () => {
        const w = await planned();
        await handOver(F.first, F.taker);
        const moved = shift(F.A.today, 3);
        await h.owner.visit.update({ where: { id: w.visitId }, data: { plannedDate: day(moved) } });
        const [r] = await push(first, [act(w.visitId, 'check_in', w.v, 0, POS)]);
        const id = r!.error!.details!.conflictId as string;
        expect((await mine(first)).find((k) => k.id === id)!.plannedDate).toBe(F.A.today);
        expect((await adminList(`visitId=${w.visitId}&to=${F.A.today}`)).map((k) => k.id)).toEqual([id]);
        const told = (await requests('visit.handover_conflict', w.visitId)) as unknown as {
          recipients: string[];
          data: { date: string };
        }[];
        const dayOf = (u: string) => told.find((t) => t.recipients.includes(u))!.data.date;
        expect([dayOf(F.first), dayOf(F.taker)]).toEqual([F.A.today, moved]);
      });
    });

    it('the same operation three times at once, and from somebody else', async () => {
      const w = await planned();
      await handOver(F.first, F.taker);
      await taken(w);
      const op = act(w.visitId, 'check_in', w.v, 40, POS);
      const same = await Promise.all([push(first, [op]), push(first, [op]), push(first, [op])]);
      expect(new Set(same.map((r) => JSON.stringify(r))).size).toBe(1);
      expect(JSON.stringify(await push(third, [op]))).not.toContain(F.taker);
      expect(await conflicts(w.visitId)).toHaveLength(1);
      // the same id with other content: not the first answer again, which would close it on the phone
      const [other] = await push(first, [{ ...op, payload: { ...op.payload, notes: 'other words' } }]);
      expect([other!.status, other!.error?.details]).toEqual(['CONFLICT', { reason: 'OPERATION_ID_REUSED' }]);
      expect(await push(first, [op])).toEqual(same[0]);
      expect(await conflicts(w.visitId)).toHaveLength(1);
    });

    it('what could not be stored is named, without its content, for whoever reads the record', async () => {
      const w = await planned();
      await handOver(F.first, F.taker);
      await taken(w);
      const form = { formKey: 'visit', formVersion: 77, values: { remark: 'IMPORTANT' } };
      await push(first, [act(w.visitId, 'complete', w.v, 40, { notes: 'n', form, customData: { gone: 'OLD' } })]);
      const [k] = await conflicts(w.visitId);
      expect(k!.notStored).toEqual(['form.*', 'form', 'customData.*']);
      const read = async (s: { headers: Record<string, string> }, path: string) =>
        (await h.http().get(`${api}${path}`).set(s.headers).expect(200)).body.data.find(
          (x: { id: string }) => x.id === k!.id,
        ) as { notStored: string[] };
      const mine = '/mobile/visits/handover-conflicts?pageSize=100';
      expect((await read(first, mine)).notStored).toEqual(k!.notStored);
      expect((await read(admin, `/admin/visits/handover-conflicts?visitId=${w.visitId}`)).notStored).toEqual(
        k!.notStored,
      );
      // the one who has the visit learns that the record exists, not what was in it
      expect((await read(taker, mine)).notStored).toEqual([]);
      const row = await h.owner.auditLog.findFirstOrThrow({
        where: { tenantId: F.tenantId, action: 'visit.handover_conflict', entityId: w.visitId },
      });
      expect(row.metadata).toMatchObject({ notStored: k!.notStored });
      expect(JSON.stringify([k, row])).not.toMatch(/IMPORTANT|OLD/);
    });

    it('a photo that shows a position in the list is noted in the access log', async () => {
      const w = await planned();
      await handOver(F.first, F.taker);
      const f = randomUUID();
      await push(first, [act(w.visitId, 'check_in', w.v, 0, { notes: 'x', photoFileIds: [f] })]);
      await h.owner.fileMetadata.update({
        where: { id: f },
        data: { status: 'READY', exif: { takenAt: null, ...POS } },
      });
      const noted = () =>
        h.owner.locationAccessAudit.count({ where: { tenantId: F.tenantId, subjectUserId: F.first } });
      const before = await noted();
      const list = () =>
        h.http().get(`${api}/admin/visits/handover-conflicts?visitId=${w.visitId}`).set(admin.headers).expect(200);
      expect((await list()).body.data[0].files[0].exif).toMatchObject(POS);
      expect(await noted()).toBe(before + 1);
      // without a position nothing is noted
      await h.owner.fileMetadata.update({ where: { id: f }, data: { exif: { takenAt: null, lat: null, lng: null } } });
      await list();
      expect(await noted()).toBe(before + 1);
    });
  });

  it('somebody who left gets no notice; the phone of somebody who left cannot push', async () => {
    const w = await planned();
    const r = await F.post(`/employees/${F.first}/exit`, {
      kind: 'EXIT',
      lastWorkingDay: F.A.today,
      reassignments: [{ group: 'visits', mode: 'REASSIGN', toUserId: F.taker }],
      reason: 'Left',
    });
    expect([r.status, r.body.error]).toEqual([200, undefined]);
    const sent = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set({ ...first.headers, 'Idempotency-Key': randomUUID() })
      .send({ deviceTime: new Date().toISOString(), operations: [act(w.visitId, 'check_in', w.v, 40, POS)] });
    expect([sent.status, sent.body.error?.code]).toEqual([403, 'DEVICE_REVOKED']);
    expect(await conflicts(w.visitId)).toEqual([]);
    // the notice of a record that names them: only to who is still here
    const started = Date.now();
    await h.owner.outboxEvent.create({
      data: {
        tenantId: F.tenantId,
        aggregateType: 'visit',
        aggregateId: w.visitId,
        eventType: 'notification.requested',
        payload: {
          templateKey: 'visit.handover_conflict',
          recipients: [F.first, F.taker],
          data: { userName: 'x', customerName: 'y', date: F.A.today },
          dedupeKey: `left:${w.visitId}`,
        },
      },
    });
    await h.app.get(OutboxDispatcher).drain();
    const rows = await h.owner.notification.findMany({
      where: {
        tenantId: F.tenantId,
        templateKey: 'visit.handover_conflict',
        createdAt: { gte: new Date(started - 1000) },
      },
    });
    expect(rows.map((n) => n.userId)).toContain(F.taker);
    expect(rows.map((n) => n.userId)).not.toContain(F.first);
    // the exit ended everything the phone could push with
    expect(await h.owner.session.count({ where: { userId: F.first, revokedAt: null } })).toBe(0);
    expect(await h.owner.device.count({ where: { userId: F.first, status: 'ACTIVE' } })).toBe(0);
  });
});
