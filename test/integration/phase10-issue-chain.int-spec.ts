import { randomUUID } from 'node:crypto';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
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

/**
 * Review H3 / L3 (PHASE10_CODE_REVIEW_BACK): a plannable issue (INSTRUCTION) is planned, copied to the daily plan,
 * published as a visit and linked when that visit completes — through the real flow (weekly generation → daily
 * generation → publish → complete), never by setting `visitId` by hand; also when the work is carried forward,
 * rescheduled or reassigned to another employee. While any item of its chain is open the issue is not planned again;
 * one visit closes every open plannable issue of its customer raised before the check-in.
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type Item = { id: string; date: string; customerId: string; source: string; state: string; visitId: string | null };
type Plan = { id: string; status: string; version: number; items: Item[] };

describeDb('Phase 10 review H3 / L3 — issue → plan → visit → issue in the real flow', () => {
  let h: Harness;
  let t: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;
  let other: Session;
  let otherId = '';
  let today = '';
  let week: Plan;
  const issues: Record<string, string> = {};

  const send = (m: 'post' | 'patch', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}${path}`).set(s.headers);
  const act = async (s: Session, visitId: string, action: string, payload: Record<string, unknown>) => {
    const v = await h.owner.visit.findUniqueOrThrow({ where: { id: visitId } });
    const r = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(s.headers)
      .send({
        operations: [
          syncOp({ entity: 'visit', entityId: visitId, op: 'ACTION', action, baseVersion: v.version, payload }),
        ],
      })
      .expect(200);
    return r.body.data.results[0] as { status: string; error?: unknown };
  };
  /** check in at the customer and complete */
  const complete = async (s: Session, visitId: string) => {
    const v = await h.owner.visit.findUniqueOrThrow({ where: { id: visitId } });
    const c = await h.owner.customer.findUniqueOrThrow({ where: { id: v.customerId } });
    const at = { lat: Number(c.lat), lng: Number(c.lng) };
    const ci = await act(s, visitId, 'check_in', at);
    expect(ci, JSON.stringify(ci)).toMatchObject({ status: 'ACCEPTED' });
    expect(await act(s, visitId, 'complete', { outcome: 'ORDER' }), 'complete').toMatchObject({ status: 'ACCEPTED' });
  };
  const issue = async (customerId: string) =>
    (
      (
        await send('post', '/admin/issues', {
          title: `Check display ${randomUUID().slice(0, 4)}`,
          typeCode: 'INSTRUCTION',
          toUserId: t.userId,
          customerId,
        }).expect(200)
      ).body.data as { id: string }
    ).id;
  const issueRow = (id: string) => h.owner.issue.findUniqueOrThrow({ where: { id } });
  const dayItem = async (userId: string, customerId: string) =>
    h.owner.planItem.findFirst({
      where: {
        tenantId: t.tenantId,
        userId,
        customerId,
        deletedAt: null,
        state: 'PLANNED',
        planId: {
          in: (
            await h.owner.plan.findMany({
              where: { tenantId: t.tenantId, kind: 'DAY', deletedAt: null },
              select: { id: true },
            })
          ).map((p) => p.id),
        },
        visitId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
    });
  /** weekly ISSUE items generated for an owner's NEXT week (the issue still planned → none for it) */
  const nextWeekIssueItems = async (owner: string) => {
    const p = (
      await send('post', '/admin/plans', { kind: 'WEEK', date: shift(today, 7), ownerUserId: owner, items: [] }).expect(
        200,
      )
    ).body.data as Plan;
    await send('post', `/admin/plans/${p.id}/generate`, { version: p.version }).expect(200);
    const items = await h.owner.planItem.findMany({ where: { planId: p.id, source: 'ISSUE', deletedAt: null } });
    await h.owner.planItem.updateMany({ where: { planId: p.id }, data: { deletedAt: new Date() } });
    await h.owner.plan.update({ where: { id: p.id }, data: { deletedAt: new Date() } });
    return items;
  };

  beforeAll(async () => {
    h = await createHarness();
    t = await seedTestTenant(h, 'P10I', { customers: 12 });
    admin = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
    field = await login(h, t.code);
    today = t.today;
    // today = the first day of a 7-day working week; approval off; visit rules relaxed; seeded visits out of the way
    const isoDow = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
    const st = (await get('/admin/org-settings').expect(200)).body.data;
    await send('patch', '/admin/org-settings', {
      weekStart: isoDow,
      workingDays: [1, 2, 3, 4, 5, 6, 7],
      version: st.version,
      reason: 'test week',
    }).expect(200);
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: t.tenantId } });
    await h.owner.approvalRule.updateMany({ where: { tenantId: t.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: t.tenantId },
      data: {
        policyDefaults: {
          beat: { approvalRequired: false },
          visit: { requireAttendance: false, photoRequired: false, minDurationMin: 0 },
        },
        configVersion: { increment: 1 },
      },
    });
    await h.owner.visit.updateMany({ where: { tenantId: t.tenantId }, data: { status: 'CANCELLED' } });
    otherId = (
      await send('post', '/admin/employees', {
        employeeCode: 'P10I-2',
        name: 'P10I second',
        mobile: '9822500011',
        roleKeys: ['FIELD_EMPLOYEE'],
        placement: { nodeId: t.nodeIds.ORG_REPORTING!.team },
        reason: 'test',
      }).expect(200)
    ).body.data.id as string;
    await h.owner.user.update({
      where: { id: otherId },
      data: {
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    other = await login(h, t.code, '9822500011');
    await h.owner.customer.updateMany({ where: { id: { in: t.customerIds } }, data: { assignedUserId: t.userId } });

    // four plannable issues on four customers, plus a second one on the first customer
    for (const [k, i] of [
      ['done', 0],
      ['carry', 1],
      ['resched', 2],
      ['reassign', 3],
    ] as const)
      issues[k] = await issue(t.customerIds[i]!);
    issues.sameCustomer = await issue(t.customerIds[0]!);

    // weekly plan generated from the inputs → submitted (approved) → daily plans generated and published
    const p = (
      await send('post', '/admin/plans', { kind: 'WEEK', date: today, ownerUserId: t.userId, items: [] }).expect(200)
    ).body.data as Plan;
    const g = (await send('post', `/admin/plans/${p.id}/generate`, { version: p.version }).expect(200)).body
      .data as Plan;
    week = (
      await send('post', `/admin/plans/${p.id}/transitions`, {
        action: 'submit',
        version: g.version ?? (await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } })).version,
      }).expect(200)
    ).body.data as Plan;
    expect(week.status).toBe('APPROVED');
    await send('post', '/admin/planning/daily/generate', { date: today }).expect(200);
    await send('post', '/admin/planning/daily/publish', { date: today }).expect(200);
  });
  afterAll(async () => h?.close());

  it('generation: one ISSUE item per customer (L3: the second issue of a customer rides on the same visit)', async () => {
    const items = await h.owner.planItem.findMany({ where: { planId: week.id, source: 'ISSUE', deletedAt: null } });
    expect(items.map((i) => i.customerId).sort()).toEqual(t.customerIds.slice(0, 4).sort());
    expect(items.find((i) => i.customerId === t.customerIds[0])!.originIssueId).toBe(issues.done);
    // every issue is planned (chain open) → next week's generation plans none of them again
    expect(await nextWeekIssueItems(t.userId)).toEqual([]);
  });

  it('daily copy → published visit → completed: the issues of that customer get the visit (no hand-set link)', async () => {
    const d = await dayItem(t.userId, t.customerIds[0]!);
    expect(d).toBeTruthy();
    expect(d!.originIssueId).toBeNull(); // the daily copy points at its weekly source only
    await complete(field, d!.visitId!);
    for (const id of [issues.done!, issues.sameCustomer!]) {
      expect((await issueRow(id)).visitId, id).toBe(d!.visitId);
      expect(await h.owner.issueComment.count({ where: { issueId: id, kind: 'VISIT_COMPLETED' } })).toBe(1);
    }
    // an issue raised after the check-in (a follow-up) is not closed by that visit and is planned again
    const later = await issue(t.customerIds[0]!);
    const again = await nextWeekIssueItems(t.userId);
    expect(again.map((i) => i.originIssueId)).toEqual([later]);
    await h.owner.issue.update({ where: { id: later }, data: { resolvedAt: new Date() } });
  });

  it('carry-forward: missed → carried to today → still planned → the carried visit completes → linked', async () => {
    const d = await dayItem(t.userId, t.customerIds[1]!);
    expect(
      await act(field, d!.visitId!, 'mark_missed', { status: 'MISSED', missedReason: 'SHOP_CLOSED' }),
    ).toMatchObject({ status: 'ACCEPTED' });
    const ex = (await get('/admin/exceptions?status=OPEN').expect(200)).body.data.find(
      (e: { planItemId: string }) => e.planItemId === d!.sourceItemId,
    ) as { id: string; version: number };
    expect(ex).toBeTruthy();
    await send('post', `/admin/exceptions/${ex.id}/actions`, {
      action: 'CARRY_FORWARD',
      version: ex.version,
      date: today,
    }).expect(200);
    expect((await nextWeekIssueItems(t.userId)).map((i) => i.originIssueId)).not.toContain(issues.carry);
    const carried = await dayItem(t.userId, t.customerIds[1]!);
    expect(carried!.visitId).not.toBe(d!.visitId);
    await complete(field, carried!.visitId!);
    expect((await issueRow(issues.carry!)).visitId).toBe(carried!.visitId);
  });

  it('reschedule: moved to tomorrow and back to today → still planned → completes → linked', async () => {
    const wi = await h.owner.planItem.findFirstOrThrow({
      where: { planId: week.id, customerId: t.customerIds[2]!, deletedAt: null, state: 'PLANNED' },
    });
    const move = async (itemId: string, date: string) => {
      const cur = await h.owner.plan.findUniqueOrThrow({ where: { id: week.id } });
      return (
        await send('post', `/admin/plans/${week.id}/items/move`, {
          version: cur.version,
          action: 'RESCHEDULE',
          itemIds: [itemId],
          date,
          reason: 'shop asked',
        }).expect(200)
      ).body.data as { plan: Plan };
    };
    const r1 = await move(wi.id, shift(today, 1));
    const follow = r1.plan.items.find((i) => i.customerId === t.customerIds[2] && i.date === shift(today, 1))!;
    expect((await nextWeekIssueItems(t.userId)).map((i) => i.originIssueId)).not.toContain(issues.resched);
    await move(follow.id, today);
    const d = await dayItem(t.userId, t.customerIds[2]!);
    expect(d?.visitId).toBeTruthy();
    await complete(field, d!.visitId!);
    expect((await issueRow(issues.resched!)).visitId).toBe(d!.visitId);
  });

  it('reassign: the work goes to another employee (waits for their week) → their visit completes → linked', async () => {
    const d = await dayItem(t.userId, t.customerIds[3]!);
    const day = await h.owner.plan.findUniqueOrThrow({ where: { id: d!.planId } });
    await send('post', `/admin/plans/${day.id}/items/move`, {
      version: day.version,
      action: 'REASSIGN',
      itemIds: [d!.id],
      userId: otherId,
      reason: 'cover',
    }).expect(200);
    // still planned while the reassigned work waits / is planned for the other employee
    expect((await nextWeekIssueItems(t.userId)).map((i) => i.originIssueId)).not.toContain(issues.reassign);
    // the other employee's week: the waiting work joins it; daily plan generated and published
    const p = (
      await send('post', '/admin/plans', { kind: 'WEEK', date: today, ownerUserId: otherId, items: [] }).expect(200)
    ).body.data as Plan;
    const cur = await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } });
    await send('post', `/admin/plans/${p.id}/generate`, { version: cur.version }).expect(200);
    const g = await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } });
    await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: g.version }).expect(200);
    await send('post', '/admin/planning/daily/generate', { date: today }).expect(200);
    await send('post', '/admin/planning/daily/publish', { date: today }).expect(200);
    const od = await dayItem(otherId, t.customerIds[3]!);
    expect(od?.visitId).toBeTruthy();
    await complete(other, od!.visitId!);
    expect((await issueRow(issues.reassign!)).visitId).toBe(od!.visitId);
  });
});
