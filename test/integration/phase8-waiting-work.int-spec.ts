import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Live-test bug (web, 2026-12-21): work moved to an employee with no weekly plan for that week looked lost — the
 * original item turned REASSIGNED / RESCHEDULED / CARRIED_FORWARD, the carry-forward record waited (`toItemId` null)
 * and nothing showed it until that week's plan was generated. Rules now: a new weekly plan of the receiver takes the
 * waiting work in at once (generated or not), running / still-open plans take it in through the job, a cancelled plan
 * gives its moved-in work back to the queue, `GET /admin/carry-forwards?waiting=true` lists it, and a migration
 * re-queues work that was already lost. One test per move path.
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const D = (day: string) => new Date(`${day}T00:00:00Z`);
type Item = { id: string; date: string; customerId: string; source: string; state: string };
type Plan = { id: string; status: string; version: number; items: Item[] };

describeDb('Phase 8 — moved work never disappears (receiver without a weekly plan)', () => {
  let h: Harness;
  const send = (m: 'post' | 'patch', path: string, body: object, s: WebSession) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession) => h.http().get(`${api}${path}`).set(s.headers);

  /** today = the week's `pos`-th day, 7 working days, approvals off, a second employee with no plans. */
  async function org(prefix: string, pos = 1) {
    const t = await seedTestTenant(h, prefix, { customers: 12 });
    const admin = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
    const isoDow = new Date(`${t.today}T00:00:00Z`).getUTCDay() || 7;
    const st = (await get('/admin/org-settings', admin).expect(200)).body.data;
    await send(
      'patch',
      '/admin/org-settings',
      { weekStart: ((isoDow - pos + 7) % 7) + 1, workingDays: [1, 2, 3, 4, 5, 6, 7], version: st.version, reason: 't' },
      admin,
    ).expect(200);
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: t.tenantId } });
    await h.owner.approvalRule.updateMany({ where: { tenantId: t.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: t.tenantId },
      data: { policyDefaults: { beat: { approvalRequired: false } } },
    });
    await h.owner.visit.updateMany({ where: { tenantId: t.tenantId }, data: { status: 'CANCELLED' } });
    await h.owner.customer.updateMany({ where: { id: { in: t.customerIds } }, data: { assignedUserId: t.userId } });
    const other = (
      await send(
        'post',
        '/admin/employees',
        {
          employeeCode: `${prefix}-2`,
          name: `${prefix} receiver`,
          mobile: '9822800001',
          roleKeys: ['FIELD_EMPLOYEE'],
          placement: { nodeId: t.nodeIds.ORG_REPORTING!.team },
          reason: 't',
        },
        admin,
      ).expect(200)
    ).body.data.id as string;
    const weekStart = shift(t.today, 1 - pos);
    return { t, admin, other, today: t.today, weekStart, weekEnd: shift(weekStart, 6) };
  }
  type O = Awaited<ReturnType<typeof org>>;

  async function approvedWeek(o: O, owner: string, date: string, items: [string, string][]): Promise<Plan> {
    const p = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date,
          ownerUserId: owner,
          items: items.map(([customerId, d]) => ({ itemType: 'VISIT', customerId, date: d })),
        },
        o.admin,
      ).expect(200)
    ).body.data as Plan;
    return (
      await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, o.admin).expect(
        200,
      )
    ).body.data as Plan;
  }
  /** The receiver's weekly plan created WITHOUT generation (the manager types it in). */
  const createPlain = async (o: O, owner: string, date: string) =>
    (await send('post', '/admin/plans', { kind: 'WEEK', date, ownerUserId: owner, items: [] }, o.admin).expect(200))
      .body.data as Plan;
  const waiting = async (o: O, userId: string) =>
    (await get(`/admin/carry-forwards?waiting=true&userId=${userId}`, o.admin).expect(200)).body.data as {
      id: string;
      customerId: string;
      toItemId: string | null;
      decision: string;
      newDate: string;
    }[];
  const absence = async (o: O, from: string, to: string) =>
    (
      (
        await send(
          'post',
          '/admin/replanning-events',
          { userId: o.t.userId, fromDate: from, toDate: to, reason: 'Sick' },
          o.admin,
        ).expect(200)
      ).body.data as { affected: { id: string; version: number; customerId: string }[] }
    ).affected;
  const bulk = (o: O, items: { id: string; version: number }[], body: object) =>
    send('post', '/admin/exceptions/bulk-actions', { items, ...body }, o.admin).expect(200);

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('exception REASSIGN (absence replanning) → waiting, listed; the receiver’s new plan (not generated) takes it in', async () => {
    const o = await org('P8W1');
    const c0 = o.t.customerIds[0]!;
    await approvedWeek(o, o.t.userId, o.today, [[c0, shift(o.today, 1)]]);
    const [ex] = await absence(o, shift(o.today, 1), shift(o.today, 1));
    const r = (
      await bulk(o, [{ id: ex!.id, version: ex!.version }], { action: 'REASSIGN', userId: o.other, reason: 'cover' })
    ).body.data as { ok: boolean }[];
    expect(r[0]!.ok).toBe(true);
    const w = await waiting(o, o.other);
    expect(w).toEqual([
      expect.objectContaining({ customerId: c0, toItemId: null, decision: 'REASSIGN', newDate: shift(o.today, 1) }),
    ]);
    // placed records are not "waiting"
    expect((await get(`/admin/carry-forwards?waiting=false&userId=${o.other}`, o.admin).expect(200)).body.data).toEqual(
      [],
    );
    const p = await createPlain(o, o.other, o.today);
    expect(p.items).toEqual([
      expect.objectContaining({ customerId: c0, date: shift(o.today, 1), source: 'REASSIGNED' }),
    ]);
    expect(await waiting(o, o.other)).toEqual([]);
    const rec = await h.owner.carryForwardRecord.findUniqueOrThrow({ where: { id: w[0]!.id } });
    expect(rec.toItemId).toBe(p.items[0]!.id);
  });

  it('planned move REASSIGN of a whole plan → waiting; generation of the receiver’s week places it', async () => {
    const o = await org('P8W2');
    const [c0, c1] = [o.t.customerIds[0]!, o.t.customerIds[1]!];
    const w = await approvedWeek(o, o.t.userId, o.today, [
      [c0, shift(o.today, 1)],
      [c1, shift(o.today, 2)],
    ]);
    const mv = (
      await send(
        'post',
        `/admin/plans/${w.id}/items/move`,
        { version: w.version, action: 'REASSIGN', userId: o.other, reason: 'leaving' },
        o.admin,
      ).expect(200)
    ).body.data as { moved: { status: string }[] };
    expect(mv.moved.map((m) => m.status)).toEqual(['ACTIONED', 'ACTIONED']);
    expect((await waiting(o, o.other)).map((x) => x.customerId).sort()).toEqual([c0, c1].sort());
    const p = (
      await send(
        'post',
        '/admin/plans',
        { kind: 'WEEK', date: o.today, ownerUserId: o.other, generate: true },
        o.admin,
      ).expect(200)
    ).body.data as Plan;
    expect(p.items.map((i) => `${i.customerId}@${i.date}`).sort()).toEqual(
      [`${c0}@${shift(o.today, 1)}`, `${c1}@${shift(o.today, 2)}`].sort(),
    );
    expect(await waiting(o, o.other)).toEqual([]);
  });

  it('exception CARRY_FORWARD / RESCHEDULE into a week with no plan → waiting → the next plan takes them in', async () => {
    const o = await org('P8W3');
    const [c0, c1] = [o.t.customerIds[0]!, o.t.customerIds[1]!];
    await approvedWeek(o, o.t.userId, o.today, [
      [c0, o.today],
      [c1, o.today],
    ]);
    const ex = await absence(o, o.today, o.today);
    const x0 = ex.find((e) => e.customerId === c0)!;
    const x1 = ex.find((e) => e.customerId === c1)!;
    await bulk(o, [{ id: x0.id, version: x0.version }], {
      action: 'CARRY_FORWARD',
      date: shift(o.today, 8),
      reason: 'next week',
    });
    await bulk(o, [{ id: x1.id, version: x1.version }], {
      action: 'RESCHEDULE',
      date: shift(o.today, 9),
      reason: 'later',
    });
    const w = await waiting(o, o.t.userId);
    expect(w.map((x) => `${x.decision}:${x.newDate}`).sort()).toEqual(
      [`CARRY_FORWARD:${shift(o.today, 8)}`, `RESCHEDULE:${shift(o.today, 9)}`].sort(),
    );
    const next = await createPlain(o, o.t.userId, shift(o.today, 7));
    expect(next.items.map((i) => `${i.customerId}@${i.date}`).sort()).toEqual(
      [`${c0}@${shift(o.today, 8)}`, `${c1}@${shift(o.today, 9)}`].sort(),
    );
  });

  it('week closure carry-forward with no next-week plan waits; work left past its week rolls into the next plan', async () => {
    const o = await org('P8W4');
    const [c0, c1] = [o.t.customerIds[0]!, o.t.customerIds[1]!];
    await approvedWeek(o, o.t.userId, o.today, [
      [c0, o.today],
      [c1, shift(o.today, 1)],
    ]);
    // today's work goes to the receiver, who never plans this week
    const [ex] = await absence(o, o.today, o.today);
    await bulk(o, [{ id: ex!.id, version: ex!.version }], {
      action: 'REASSIGN',
      userId: o.other,
      date: o.today,
      reason: 'cover',
    });
    // c1 is never visited: the closure carries it to next week, where the field user has no plan either
    const r = await h.app.get(PlanningMaintenanceJob).runTenant(o.t.tenantId, o.weekEnd, '23:30');
    expect(r.stepsFailed).toBeUndefined();
    // the receiver's work is still waiting after the week ended — nothing dropped it
    const w = await waiting(o, o.other);
    expect(w).toEqual([expect.objectContaining({ customerId: c0, newDate: o.today })]);
    const carried = (await waiting(o, o.t.userId)).filter((x) => x.customerId !== c0); // c0: given to the receiver
    expect(carried).toEqual([
      expect.objectContaining({ customerId: c1, decision: 'CARRY_FORWARD', newDate: shift(o.today, 8) }),
    ]);
    const own = await createPlain(o, o.t.userId, shift(o.today, 7));
    expect(own.items).toEqual([
      expect.objectContaining({ customerId: c1, date: shift(o.today, 8), source: 'CARRY_FORWARD' }),
    ]);
    // the receiver's next week plan (not generated) takes it in on the first working day
    const next = await createPlain(o, o.other, shift(o.today, 7));
    expect(next.items).toEqual([expect.objectContaining({ customerId: c0, date: shift(o.today, 7) })]);
  });

  it('approved REASSIGN (organization rule) applies the move to a receiver without a plan → waiting → absorbed', async () => {
    const o = await org('P8W5');
    const c0 = o.t.customerIds[0]!;
    await approvedWeek(o, o.t.userId, o.today, [[c0, shift(o.today, 2)]]);
    await send(
      'post',
      '/admin/studio/approval-rules',
      {
        key: 'w5_reassign',
        labels: { en: 'R', hi: 'R', mr: 'R' },
        entityKey: 'carry_forward',
        definition: {
          triggerActions: ['reassign'],
          steps: [{ route: { type: 'USERS', userIds: [o.t.managerId] }, mode: 'ANY', slaHours: 2 }],
        },
        reason: 't',
      },
      o.admin,
    ).expect(201);
    await send(
      'post',
      '/admin/studio/approval-rules/w5_reassign/publish',
      { version: 1, reason: 'go' },
      o.admin,
    ).expect(201);
    const [ex] = await absence(o, shift(o.today, 2), shift(o.today, 2));
    const res = (
      await bulk(o, [{ id: ex!.id, version: ex!.version }], { action: 'REASSIGN', userId: o.other, reason: 'cover' })
    ).body.data as { exception: { approvalRequestId: string | null } }[];
    const reqId = res[0]!.exception.approvalRequestId!;
    expect(reqId).toBeTruthy();
    expect(await waiting(o, o.other)).toEqual([]); // nothing moved before the decision
    const mgr = await webLogin(h, o.t.code, '9876543211');
    await h
      .http()
      .post(`${api}/approvals/requests/${reqId}/actions`)
      .set(mgr.headers)
      .send({ action: 'APPROVE', version: 1, operationId: randomUUID() })
      .expect(201);
    expect(await waiting(o, o.other)).toEqual([expect.objectContaining({ customerId: c0, decision: 'REASSIGN' })]);
    const p = await createPlain(o, o.other, o.today);
    expect(p.items).toEqual([expect.objectContaining({ customerId: c0, date: shift(o.today, 2) })]);
  });

  it('a cancelled plan gives its moved-in work back to the queue; the replacement plan takes it in', async () => {
    const o = await org('P8W6');
    const c0 = o.t.customerIds[0]!;
    await approvedWeek(o, o.t.userId, o.today, [[c0, shift(o.today, 1)]]);
    const rp = await createPlain(o, o.other, o.today); // receiver has a draft plan: the move lands in it
    const [ex] = await absence(o, shift(o.today, 1), shift(o.today, 1));
    await bulk(o, [{ id: ex!.id, version: ex!.version }], { action: 'REASSIGN', userId: o.other, reason: 'cover' });
    let cur = (await get(`/admin/plans/${rp.id}`, o.admin).expect(200)).body.data as Plan;
    expect(cur.items.map((i) => i.customerId)).toEqual([c0]);
    await send(
      'post',
      `/admin/plans/${rp.id}/transitions`,
      { action: 'cancel', version: cur.version, comment: 'wrong plan' },
      o.admin,
    ).expect(200);
    expect(await waiting(o, o.other)).toEqual([expect.objectContaining({ customerId: c0 })]);
    // a replacement plan typed later: taken in on creation
    cur = await createPlain(o, o.other, o.today);
    expect(cur.items.map((i) => i.customerId)).toEqual([c0]);
    expect(await waiting(o, o.other)).toEqual([]);
  });

  it('migration repair re-queues moved work that has no record (idempotent); the running plan takes it in', async () => {
    const o = await org('P8W7');
    const [c0, c1] = [o.t.customerIds[0]!, o.t.customerIds[1]!];
    const w = await approvedWeek(o, o.t.userId, o.today, [
      [c0, shift(o.today, 1)],
      [c1, shift(o.today, 2)],
    ]);
    // the live-test state: an item marked REASSIGNED with no carry-forward record and no follow-up
    const lost = w.items.find((i) => i.customerId === c0)!;
    await h.owner.planItem.update({ where: { id: lost.id }, data: { state: 'REASSIGNED' } });
    const sql = readFileSync('prisma/migrations/20270113120000_phase8_requeue_moved_work/migration.sql', 'utf8');
    const statements = sql
      .split(/;\s*\n/)
      .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
      .filter(Boolean);
    expect(statements).toHaveLength(2);
    for (let i = 0; i < 2; i++) for (const s of statements) await h.owner.$executeRawUnsafe(s);
    const recs = await h.owner.carryForwardRecord.findMany({ where: { fromItemId: lost.id } });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      toItemId: null,
      decision: 'REASSIGN',
      newUserId: o.t.userId,
      newDate: D(shift(o.today, 1)),
      reasonCode: 'REQUEUED',
    });
    // the owner's running (approved) week takes it back in through the daily job
    const r = await h.app.get(PlanningMaintenanceJob).runTenant(o.t.tenantId, o.today, '06:00');
    expect(r.waitingAbsorbed).toBe(1);
    const p = (await get(`/admin/plans/${w.id}`, o.admin).expect(200)).body.data as Plan;
    expect(
      p.items
        .filter((i) => i.customerId === c0)
        .map((i) => i.state)
        .sort(),
    ).toEqual(['PLANNED', 'REASSIGNED']);
  });
});
