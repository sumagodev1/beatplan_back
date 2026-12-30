import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { localTimeIn, todayIn } from '../../src/common/dates.js';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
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
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const L = (en: string) => ({ en });
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type S = { headers: Record<string, string> };
type Item = {
  id: string;
  date: string;
  customerId: string;
  state: string;
  source: string;
  visitId: string | null;
  origin: { itemId: string; carryForwardCount: number; moves: { action: string }[] } | null;
};
type Plan = {
  id: string;
  status: string;
  version: number;
  items: Item[];
  periodId: string;
  approvalRequestId?: string;
};

/**
 * BUILD_GUIDE P.2 — the end-to-end business example (Phase 8 gate; again in Phase 14), through the public API wherever
 * one exists. The organization's hierarchy is built with the hierarchy API: Business Head (org admin, HQ) → Regional
 * Head (MGR-1) → 2 Areas (Area Managers) → Sales Managers → Team Leader → 4 Sales Executives (A = the seeded field user).
 * Fixtures written directly (no API yet, documented in DECISIONS_LOG): the tenant's level limit (platform plan), the
 * customers' owners, and the order / collection values of completed visits (orders and collections arrive in Phase 13;
 * the KPI definitions read them as visit form fields).
 */
describeDb('E2E: P.2 business example — targets → weekly plans → execution → exceptions → closure → next week', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;
  let head: WebSession; // Business Head = org admin
  let regional: WebSession; // MGR-1
  let am1: WebSession;
  let sm1: WebSession;
  let tl1: WebSession;
  let execA: Session;
  const ids: Record<string, string> = {};
  const nodes: Record<string, string> = {};
  const plans: Record<string, Plan> = {};
  let today = '';
  let weekEnd = '';
  let absDay = '';
  let weekPeriodId = '';
  let claimRequestId = '';

  const send = (m: 'post' | 'put' | 'patch', path: string, body: object, s: S) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const push = (s: Session, operations: unknown[]) =>
    h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations }).expect(200);

  beforeAll(async () => {
    // the offline visits lie three hours before now, on the day of the plan: it is noon whenever the file runs. The end of
    // the week and the days after it are named by the cases themselves
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(localTimeIn(todayIn('Asia/Kolkata'), '12:00', 'Asia/Kolkata'));
    h = await createHarness();
    T = await seedTestTenant(h, 'P2', { customers: 80 });
    today = T.today;
    // fixture: the platform plan allows the 7 levels this example needs (P.2 step 10 adds one)
    await h.owner.tenant.update({
      where: { id: T.tenantId },
      data: {
        maxHierarchyLevels: 8,
        policyDefaults: {
          planning: { maxVisitsPerDay: 40 },
          // harness defaults of the Phase 9 visit rules (kept when the policy document is replaced)
          visit: {
            requireAttendance: false,
            photoRequired: false,
            minDurationMin: 0,
            // Phase 11 B4b (§2.9): productive by the outcome only, as this example was written (a new organization
            // starts with OUTCOME_OR_FORM_OR_TASK, under which a visit with a completed form is productive too)
            productiveRule: 'OUTCOME',
          },
        },
      },
    });
    head = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    regional = await webLogin(h, T.code, '9876543211');
    // Weekday independence (review T1): the organization's week starts the day before today (settings API), so today is
    // always the 2nd day of the week, the absence day the 3rd and the week ends 5 days later, whatever the run weekday
    // (incl. the last day of a Monday-based week). Fixture: a 7-day working calendar (no weekly off), so no generated
    // or carried work depends on which real weekday the run falls on.
    const isoDow = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
    const st = (await get('/admin/org-settings', head).expect(200)).body.data;
    await send(
      'patch',
      '/admin/org-settings',
      { weekStart: ((isoDow + 5) % 7) + 1, workingDays: [1, 2, 3, 4, 5, 6, 7], version: st.version, reason: 'P.2' },
      head,
    ).expect(200);
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: T.tenantId } });

    // ── hierarchy: levels + nodes + people through the API ──
    const tree = '/admin/hierarchy/trees/ORG_REPORTING';
    for (const key of ['SALES_MANAGER', 'TEAM_LEADER', 'EXECUTIVE'])
      await send('post', `${tree}/levels`, { key, labels: L(key), reason: 'P.2 structure' }, head).expect(200);
    const node = async (code: string, parentId: string | undefined) =>
      (
        await send(
          'post',
          '/admin/hierarchy/nodes',
          { treeKey: 'ORG_REPORTING', parentId, code, name: code, reason: 'P.2 structure' },
          head,
        ).expect(200)
      ).body.data.id as string;
    const n = T.nodeIds.ORG_REPORTING!;
    nodes.REG = n.mgr!;
    nodes.AREA1 = n.team!;
    nodes.AREA2 = await node('AREA-2', n.mgr);
    nodes.SM1 = await node('SM-1', nodes.AREA1);
    nodes.SM2 = await node('SM-2', nodes.AREA1);
    nodes.SM3 = await node('SM-3', nodes.AREA2);
    nodes.TL1 = await node('TL-1', nodes.SM1);
    for (const x of ['A', 'B', 'C', 'D']) nodes[`EX${x}`] = await node(`EX-${x}`, nodes.TL1);
    const hire = async (code: string, mobile: string, role: string, nodeId: string | undefined) =>
      (
        await send(
          'post',
          '/admin/employees',
          { employeeCode: code, name: code, mobile, roleKeys: [role], placement: { nodeId }, reason: 'P.2 hire' },
          head,
        ).expect(200)
      ).body.data.id as string;
    ids.AM1 = await hire('AM-1', '9822400001', 'MANAGER', nodes.AREA1);
    ids.AM2 = await hire('AM-2', '9822400002', 'MANAGER', nodes.AREA2);
    ids.SM1 = await hire('SM-1', '9822400003', 'MANAGER', nodes.SM1);
    ids.SM2 = await hire('SM-2', '9822400004', 'MANAGER', nodes.SM2);
    ids.TL1 = await hire('TL-1', '9822400005', 'MANAGER', nodes.TL1);
    ids.A = T.userId;
    ids.B = await hire('EX-B', '9822400006', 'FIELD_EMPLOYEE', nodes.EXB);
    ids.C = await hire('EX-C', '9822400007', 'FIELD_EMPLOYEE', nodes.EXC);
    ids.D = await hire('EX-D', '9822400008', 'FIELD_EMPLOYEE', nodes.EXD);
    // Executive A (seeded on AREA-1) moves down to EX-A
    await send(
      'post',
      `/admin/hierarchy/users/${ids.A}/transfer`,
      { treeKey: 'ORG_REPORTING', toNodeId: nodes.EXA, reason: 'P.2 structure' },
      head,
    ).expect(200);
    am1 = await webOtpLogin(h, T.code, '9822400001');
    sm1 = await webOtpLogin(h, T.code, '9822400003');
    tl1 = await webOtpLogin(h, T.code, '9822400005');
    execA = await login(h, T.code);
    // fixture: 20 customers per executive (customer ownership); Phase 11 B4b (§2.9, coverage rule): every one to be
    // visited weekly, so every one of them is due in the week (none was visited before: the visits below are cancelled)
    for (const [i, x] of ['A', 'B', 'C', 'D'].entries()) {
      const own = T.customerIds.slice(i * 20, i * 20 + 20);
      await h.owner.customer.updateMany({
        where: { id: { in: own } },
        data: { assignedUserId: ids[x], visitFrequency: 'WEEKLY' },
      });
      // the history says the same: the coverage rule reads who was responsible at the end of the week from it
      await h.owner.customerAssignment.updateMany({ where: { customerId: { in: own } }, data: { userId: ids[x] } });
    }
    await h.owner.visit.updateMany({ where: { tenantId: T.tenantId }, data: { status: 'CANCELLED' } });

    const weekStart = shift(today, -1);
    weekEnd = shift(weekStart, 6);
    absDay = shift(weekStart, 2); // the week's 3rd day: always after today
  });
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('1–2. targets: Business Head sets the month; Regional Head → 2 areas; Area Manager → Sales Managers (≤ parent)', async () => {
    const month: Record<string, { id: string; version: number }> = {};
    for (const [typeCode, value] of [
      ['SALES', 1_000_000],
      ['COVERAGE', 90],
      ['COLLECTION', 600_000],
      ['NEW_CUSTOMER', 20],
    ] as const) {
      const t = (await send('post', '/admin/targets', { periodKind: 'MONTH', typeCode, value }, head).expect(200)).body
        .data;
      month[typeCode] = (
        await send(
          'post',
          `/admin/targets/${t.id}/transitions`,
          { action: 'publish', version: t.version },
          head,
        ).expect(200)
      ).body.data;
      expect(month[typeCode]).toMatchObject({ status: 'PUBLISHED' });
    }
    const sales = month.SALES!;
    let t = (
      await send(
        'put',
        `/admin/targets/${sales.id}/allocations`,
        { version: sales.version, allocations: [{ nodeId: nodes.REG, value: 1_000_000 }] },
        head,
      ).expect(200)
    ).body.data;
    const regShare = t.allocations.find((a: { nodeId: string }) => a.nodeId === nodes.REG).id as string;
    // Regional Head: two areas, never more than the region's share
    const over = await send(
      'put',
      `/admin/targets/${sales.id}/allocations`,
      {
        version: t.version,
        parentAllocationId: regShare,
        allocations: [
          { nodeId: nodes.AREA1, value: 700_000 },
          { nodeId: nodes.AREA2, value: 400_000 },
        ],
      },
      regional,
    ).expect(409);
    expect(over.body.error.code).toBe('EXCEEDS_PARENT');
    t = (
      await send(
        'put',
        `/admin/targets/${sales.id}/allocations`,
        {
          version: t.version,
          parentAllocationId: regShare,
          allocations: [
            { nodeId: nodes.AREA1, value: 600_000 },
            { nodeId: nodes.AREA2, value: 400_000 },
          ],
        },
        regional,
      ).expect(200)
    ).body.data;
    const area1 = t.allocations.find((a: { nodeId: string }) => a.nodeId === nodes.AREA1).id as string;
    const area2 = t.allocations.find((a: { nodeId: string }) => a.nodeId === nodes.AREA2).id as string;
    // Area Manager 1 → Sales Managers
    t = (
      await send(
        'put',
        `/admin/targets/${sales.id}/allocations`,
        {
          version: t.version,
          parentAllocationId: area1,
          allocations: [
            { nodeId: nodes.SM1, value: 350_000 },
            { nodeId: nodes.SM2, value: 250_000 },
          ],
        },
        am1,
      ).expect(200)
    ).body.data;
    expect(t.allocations.find((a: { id: string }) => a.id === area1)).toMatchObject({ value: 600_000, remaining: 0 });
    // Area Manager 1 does not see Area 2's share and cannot touch it (out of scope)
    expect(t.allocations.some((a: { id: string }) => a.id === area2)).toBe(false);
    await send(
      'put',
      `/admin/targets/${sales.id}/allocations`,
      { version: t.version, parentAllocationId: area2, allocations: [{ nodeId: nodes.SM3, value: 1 }] },
      am1,
    ).expect((r) => expect([403, 404]).toContain(r.status));

    // the week's visit target of Executive A (achievement in the week summary)
    const wk = (
      await send(
        'post',
        '/admin/targets',
        { periodKind: 'WEEK', typeCode: 'VISIT', value: 20, nodeId: nodes.EXA },
        head,
      ).expect(200)
    ).body.data;
    const wa = (
      await send(
        'put',
        `/admin/targets/${wk.id}/allocations`,
        { version: wk.version, allocations: [{ userId: ids.A, value: 20 }] },
        head,
      ).expect(200)
    ).body.data;
    await send('post', `/admin/targets/${wk.id}/transitions`, { action: 'publish', version: wa.version }, head).expect(
      200,
    );
  });

  it('3. Sales Manager plans the week of 4 executives (20 visits each), submits; Area Manager approves (1 level up)', async () => {
    // Executive D's week is generated from his beats end to end (review T1): beat D1 on today + day 3 (weekly → planned
    // once, today), beat D2 on day 3 (a holiday) + day 5 (weekly → the holiday is skipped, the customers go to day 5)
    const dow = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() || 7;
    const dCusts = T.customerIds.slice(60, 80);
    const beats: [string[], string[]][] = [
      [dCusts.slice(0, 10), [today, shift(today, 2)]],
      [dCusts.slice(10), [shift(today, 1), shift(today, 3)]],
    ];
    for (const [n, [customerIds, days]] of beats.entries()) {
      const b = (
        await send(
          'post',
          '/admin/beats',
          {
            name: `D beat ${n + 1}`,
            preferredDays: days.map(dow),
            frequencyCode: 'WEEKLY',
            customerIds,
            reason: 'P.2 beats',
          },
          head,
        ).expect(200)
      ).body.data;
      await send(
        'post',
        `/admin/beats/${b.id}/assignments`,
        { kind: 'USER', targetId: ids.D, effectiveFrom: today, version: b.version, reason: 'P.2 beats' },
        head,
      ).expect(200);
    }
    await send(
      'post',
      '/admin/holidays',
      { date: shift(today, 1), name: 'P.2 holiday', typeCode: 'NATIONAL', reason: 'P.2' },
      head,
    ).expect(201);

    for (const [i, x] of ['A', 'B', 'C', 'D'].entries()) {
      const custs = T.customerIds.slice(i * 20, i * 20 + 20);
      // 8 of B's visits fall on the day he will be absent (the rest today); A and C visit today; D is generated
      const dayOf = (j: number) => (x === 'B' && j < 8 ? absDay : today);
      const p = (
        await send(
          'post',
          '/admin/plans',
          x === 'D'
            ? { kind: 'WEEK', date: today, ownerUserId: ids[x], generate: true }
            : {
                kind: 'WEEK',
                date: today,
                ownerUserId: ids[x],
                items: custs.map((customerId, j) => ({ itemType: 'VISIT', customerId, date: dayOf(j) })),
              },
          sm1,
        ).expect(200)
      ).body.data as Plan;
      expect(p.items).toHaveLength(20);
      if (x === 'D') {
        const on = (d: string) =>
          p.items
            .filter((it) => it.date === d)
            .map((it) => it.customerId)
            .sort();
        expect(p.items.every((it) => it.source === 'GENERATED')).toBe(true);
        expect(on(today)).toEqual([...dCusts.slice(0, 10)].sort());
        expect(on(shift(today, 1))).toEqual([]); // holiday
        expect(on(shift(today, 2))).toEqual([]); // weekly frequency: already planned today
        expect(on(shift(today, 3))).toEqual([...dCusts.slice(10)].sort());
      }
      // the plan's week is the organization's week (starts yesterday)
      const period = await h.owner.planningPeriod.findUniqueOrThrow({ where: { id: p.periodId } });
      expect(period.startDate.toISOString().slice(0, 10)).toBe(shift(today, -1));
      weekPeriodId = p.periodId;
      const sub = (
        await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, sm1).expect(
          200,
        )
      ).body.data as Plan;
      expect(sub.status).toBe('SUBMITTED');
      plans[x] = sub;
    }
    // the Area Manager's inbox holds the 4 requests (one level above the submitting Sales Manager)
    const inbox = (await get('/approvals/inbox', am1).expect(200)).body.data as { id: string; recordId: string }[];
    expect(inbox).toHaveLength(4);
    expect((await get('/approvals/inbox', tl1).expect(200)).body.data).toEqual([]);
    for (const r of inbox) {
      const d = (await get(`/approvals/requests/${r.id}`, am1).expect(200)).body.data;
      await h
        .http()
        .post(`${api}/approvals/requests/${r.id}/actions`)
        .set(am1.headers)
        .send({ action: 'APPROVE', version: d.version, operationId: randomUUID(), comment: 'OK' })
        .expect(201);
    }
    for (const x of ['A', 'B', 'C', 'D']) {
      plans[x] = (await get(`/admin/plans/${plans[x]!.id}`, sm1).expect(200)).body.data;
      expect(plans[x]!.status).toBe('APPROVED');
    }
  });

  it('4–5. Team Leader publishes daily plans; Executive A works offline: 15 done (10 orders), 3 missed, 2 pending', async () => {
    await send('post', '/admin/planning/daily/generate', { date: today }, tl1).expect(200);
    const pub = (await send('post', '/admin/planning/daily/publish', { date: today }, tl1).expect(200)).body.data;
    expect(pub.plans).toBeGreaterThanOrEqual(3);
    const mine = (await get(`/mobile/plans?date=${today}`, execA).expect(200)).body.data;
    expect(mine.day.items).toHaveLength(20);
    // D's generated beat work reached his published daily plan with visits (generation → daily → publish → visits)
    const dPlan = await h.owner.plan.findFirstOrThrow({
      where: { ownerUserId: ids.D, kind: 'DAY', parentPlanId: plans.D!.id, deletedAt: null },
    });
    expect(dPlan.publishedAt).not.toBeNull();
    const dDay = await h.owner.planItem.findMany({ where: { planId: dPlan.id, deletedAt: null } });
    expect(dDay).toHaveLength(10);
    expect(dDay.every((i) => i.visitId && i.source === 'GENERATED')).toBe(true);
    const visitIds = (mine.day.items as Item[]).map((i) => i.visitId!);
    const v = new Map(
      (await h.owner.visit.findMany({ where: { id: { in: visitIds } } })).map((x) => [x.id, x.version] as const),
    );
    const morning = new Date(Date.now() - 3 * 3600_000).toISOString();
    const done = visitIds.slice(0, 15).flatMap((id, j) => [
      syncOp({
        entity: 'visit',
        entityId: id,
        op: 'ACTION',
        action: 'check_in',
        baseVersion: v.get(id),
        clientTime: morning,
        payload: { lat: 20, lng: 73.8 },
      }),
      syncOp({
        entity: 'visit',
        entityId: id,
        op: 'ACTION',
        action: 'complete',
        baseVersion: v.get(id)! + 1,
        clientTime: morning,
        payload: { lat: 20, lng: 73.8, outcome: j < 10 ? 'ORDER' : 'NO_ORDER', comment: 'ok' },
      }),
    ]);
    // offline for part of the day: the queue goes up in two pushes; the first is retried (idempotent)
    const first = done.slice(0, 16);
    const r1 = (await push(execA, first)).body.data.results as { status: string }[];
    expect(r1.every((x) => x.status === 'ACCEPTED')).toBe(true);
    const again = (await push(execA, first)).body.data.results as { status: string }[];
    expect(again.every((x) => x.status === 'DUPLICATE_ALREADY_PROCESSED')).toBe(true);
    const r2 = (await push(execA, done.slice(16))).body.data.results as { status: string }[];
    expect(r2.every((x) => x.status === 'ACCEPTED')).toBe(true);
    // missed: shop closed, customer unavailable, Other (+ remark; without one it is refused)
    const [m1, m2, m3] = visitIds.slice(15, 18) as [string, string, string];
    const noRemark = (
      await push(execA, [
        syncOp({
          entity: 'visit',
          entityId: m3,
          op: 'ACTION',
          action: 'mark_missed',
          baseVersion: 1,
          payload: { missedReason: 'OTHER' },
        }),
      ])
    ).body.data.results[0];
    expect(noRemark).toMatchObject({ status: 'REJECTED' });
    const r3 = (
      await push(execA, [
        syncOp({
          entity: 'visit',
          entityId: m1,
          op: 'ACTION',
          action: 'mark_missed',
          baseVersion: 1,
          payload: { missedReason: 'SHOP_CLOSED' },
        }),
        syncOp({
          entity: 'visit',
          entityId: m2,
          op: 'ACTION',
          action: 'mark_missed',
          baseVersion: 1,
          payload: { missedReason: 'OWNER_ABSENT' },
        }),
        syncOp({
          entity: 'visit',
          entityId: m3,
          op: 'ACTION',
          action: 'mark_missed',
          baseVersion: 1,
          payload: { missedReason: 'OTHER', notes: 'Road blocked by a procession' },
        }),
      ])
    ).body.data.results as { status: string }[];
    expect(r3.map((x) => x.status)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED']);
    // fixture (orders / collections are Phase 13): order value on the 10 productive visits, collection on 5. Every
    // completed visit carries several form submissions (review T1 / H3): an earlier capture that was corrected, the
    // final capture and a transition form without values — the figures must count each visit and its value once.
    const sub = (id: string, data: object, at: number) => ({
      tenantId: T.tenantId,
      formKey: 'visit_capture',
      formVersion: 1,
      entityKey: 'visit',
      recordId: id,
      data,
      submittedBy: ids.A!,
      operationId: randomUUID(),
      createdAt: new Date(Date.now() - at * 60_000),
    });
    await h.owner.formSubmission.createMany({
      data: visitIds
        .slice(0, 15)
        .flatMap((id, j) => [
          ...(j < 10
            ? [
                sub(id, { orderValue: 7000, ...(j < 5 ? { collectionAmount: 9000 } : {}) }, 30),
                sub(id, { orderValue: 5000, ...(j < 5 ? { collectionAmount: 2000 } : {}) }, 20),
              ]
            : []),
          { ...sub(id, { comment: 'checked out' }, 10), formKey: 'visit_complete' },
        ]),
    });
    const ex = (await get(`/admin/exceptions?userId=${ids.A}&status=OPEN`, sm1).expect(200)).body.data as {
      kind: string;
      reasonCode: string;
      remark: string | null;
    }[];
    expect(ex.map((e) => e.reasonCode).sort()).toEqual(['OTHER', 'OWNER_ABSENT', 'SHOP_CLOSED']);
    expect(ex.find((e) => e.reasonCode === 'OTHER')!.remark).toBe('Road blocked by a procession');
  });

  it('6. Executive B absent on Wednesday → replanning: 5 priority customers to Executive C, 3 carried forward', async () => {
    const ev = (
      await send(
        'post',
        '/admin/replanning-events',
        { userId: ids.B, fromDate: absDay, toDate: absDay, reason: 'Sick leave' },
        sm1,
      ).expect(200)
    ).body.data;
    expect(ev.affected).toHaveLength(8);
    const affected = (ev.affected as { id: string; version: number }[]).map(({ id, version }) => ({ id, version }));
    const reassign = (
      await send(
        'post',
        '/admin/exceptions/bulk-actions',
        { items: affected.slice(0, 5), action: 'REASSIGN', userId: ids.C, date: absDay, reason: 'Priority customers' },
        sm1,
      ).expect(200)
    ).body.data as { ok: boolean }[];
    expect(reassign.every((x) => x.ok)).toBe(true);
    const carry = (
      await send(
        'post',
        '/admin/exceptions/bulk-actions',
        { items: affected.slice(5), action: 'CARRY_FORWARD', date: shift(absDay, 7), reason: 'Next visit day' },
        sm1,
      ).expect(200)
    ).body.data as { ok: boolean }[];
    expect(carry.every((x) => x.ok)).toBe(true);
    const c = (await get(`/admin/plans/${plans.C!.id}`, sm1).expect(200)).body.data as Plan;
    const moved = c.items.filter((i) => i.source === 'REASSIGNED');
    expect(moved).toHaveLength(5);
    expect(moved.every((i) => i.date === absDay && i.origin?.moves.some((m) => m.action === 'REASSIGN'))).toBe(true);
  });

  it('6 (leave variant). Executive D applies for leave on the phone; Team Leader approves → absence replanning', async () => {
    // Phase 9 (§3): the absence comes from an approved leave instead of the manager's replanning event
    const leaveDay = shift(today, 3); // D's generated visits of the week's 4th day
    const execD = await login(h, T.code, '9822400008');
    const lr = (
      await h
        .http()
        .post(`${api}/mobile/leave/requests`)
        .set({ ...execD.headers, 'Idempotency-Key': randomUUID() })
        .send({ typeCode: 'UNPAID', fromDate: leaveDay, toDate: leaveDay, reason: 'Family function' })
        .expect(200)
    ).body.data as { id: string; status: string; approvalRequestId: string; impact: { plannedVisits: number } };
    expect(lr.status).toBe('PENDING');
    expect(lr.impact.plannedVisits).toBe(10);
    // routed one level up: the Team Leader's inbox (period + subject on the row)
    const item = (
      (await get('/approvals/inbox', tl1).expect(200)).body.data as {
        id: string;
        version: number;
        recordId: string;
        period: { start: string } | null;
        subject: { id: string } | null;
      }[]
    ).find((i) => i.recordId === lr.id)!;
    expect(item).toMatchObject({ period: { start: leaveDay }, subject: { id: ids.D } });
    await h
      .http()
      .post(`${api}/approvals/requests/${item.id}/actions`)
      .set(tl1.headers)
      .send({ action: 'APPROVE', version: item.version, operationId: randomUUID() })
      .expect(201);
    expect((await h.owner.leaveRequest.findUniqueOrThrow({ where: { id: lr.id } })).status).toBe('APPROVED');
    const ev = await h.owner.replanningEvent.findFirstOrThrow({ where: { leaveRequestId: lr.id } });
    expect(ev).toMatchObject({ trigger: 'LEAVE', status: 'OPEN', affectedCount: 10 });
    expect(
      await h.owner.exceptionEvent.count({ where: { replanningEventId: ev.id, kind: 'ABSENCE', status: 'OPEN' } }),
    ).toBe(10);
  });

  it('9. expense claim ₹6,200 by Executive A routes two levels up (rule > ₹5,000)', async () => {
    // Phase 9 (§8): the expenses module with the seed rule expense_claim_over_5000 (two levels up)
    const weekStart = shift(weekEnd, -6);
    const draft = (
      await h
        .http()
        .post(`${api}/mobile/expense-claims`)
        .set({ ...execA.headers, 'Idempotency-Key': randomUUID() })
        .send({
          title: 'Travel to Nashik Road',
          periodFrom: weekStart,
          periodTo: weekEnd,
          items: [
            { typeCode: 'FUEL', date: weekStart, amount: 4200, description: 'Fuel' },
            { typeCode: 'MISC', date: weekStart, amount: 2000, description: 'Toll' },
          ],
        })
        .expect(200)
    ).body.data as { id: string; version: number; totalAmount: number };
    expect(draft.totalAmount).toBe(6200);
    const sub = (
      await h
        .http()
        .post(`${api}/mobile/expense-claims/${draft.id}/transitions`)
        .set({ ...execA.headers, 'Idempotency-Key': randomUUID() })
        .send({ action: 'submit', version: draft.version, comment: 'Fuel + toll' })
        .expect(200)
    ).body.data as { status: string; approvalRequestId: string };
    expect(sub.status).toBe('SUBMITTED');
    claimRequestId = sub.approvalRequestId;
    const d = (await get(`/approvals/requests/${claimRequestId}`, tl1).expect(200)).body.data;
    expect(d.steps).toHaveLength(2);
    expect(d.steps[0].approvers).toEqual([expect.objectContaining({ userId: ids.TL1 })]);
    // first level (Team Leader) approves now; the second level decides after the restructure (step 10)
    await h
      .http()
      .post(`${api}/approvals/requests/${claimRequestId}/actions`)
      .set(tl1.headers)
      .send({ action: 'APPROVE', version: d.version, operationId: randomUUID() })
      .expect(201);
  });

  it('7–8. week closes (job): figures correct; next week holds the carried-forward and pending work with history', async () => {
    // next week's plans already exist as drafts (the Sales Manager plans ahead)
    const next = shift(weekEnd, 1);
    for (const x of ['A', 'B']) {
      plans[`next${x}`] = (
        await send('post', '/admin/plans', { kind: 'WEEK', date: next, ownerUserId: ids[x], items: [] }, sm1).expect(
          200,
        )
      ).body.data;
    }
    // B's 3 visits carried forward on Wednesday were waiting for that week: his new plan takes them in at creation
    // (moved work never waits unseen), generating afterwards adds nothing twice
    const carriedIn = (plans.nextB as unknown as { items: { source: string }[] }).items.filter(
      (i) => i.source !== 'GENERATED' && i.source !== 'MANUAL',
    );
    expect(carriedIn.length).toBeGreaterThanOrEqual(3);
    const gB = (
      await send('post', `/admin/plans/${plans.nextB!.id}/generate`, { version: plans.nextB!.version }, sm1).expect(200)
    ).body.data as { added: number; plan: { items: { source: string }[] } };
    expect(gB.plan.items.filter((i) => i.source !== 'GENERATED' && i.source !== 'MANUAL')).toHaveLength(
      carriedIn.length,
    );
    const job = h.app.get(PlanningMaintenanceJob);
    const r = await job.runTenant(T.tenantId, weekEnd, '23:30');
    expect(r.weeksClosed).toBe(1);

    const s = (await get(`/admin/planning/weeks/summary?periodId=${weekPeriodId}&userId=${ids.A}`, sm1).expect(200))
      .body.data;
    expect(s.frozen).toBe(true);
    const a = s.employees.find((e: { userId: string }) => e.userId === ids.A);
    expect(a).toMatchObject({
      planned: 20,
      completed: 15,
      missed: 3,
      pending: 2,
      carriedForward: 5,
      sales: 50_000,
      collection: 10_000,
      // Phase 11 B4b (§2.4 coverage rule, by hand): A's 20 customers are visited weekly and were never visited
      // before, so all 20 are due by the end of the week; 15 of them were visited → 15 ÷ 20 = 75.00
      coveragePct: 75,
      adherencePct: 75,
      target: 20,
      achievementPct: 75,
      gap: 5,
    });
    // by hand: 10 of the 15 completed visits have the outcome ORDER (productive by the policy OUTCOME) → 66.67
    expect(a.productivePct).toBeCloseTo(66.67, 1);

    // A's next week: the 3 missed + 2 pending visits, original history visible
    const nA = (await get(`/admin/plans/${plans.nextA!.id}`, sm1).expect(200)).body.data as Plan;
    const carried = nA.items.filter((i) => i.source === 'CARRY_FORWARD');
    expect(carried).toHaveLength(5);
    expect(carried.every((i) => i.origin && i.origin.carryForwardCount === 1)).toBe(true);
    const originals = new Set(plans.A!.items.map((i) => i.id));
    expect(carried.every((i) => originals.has(i.origin!.itemId))).toBe(true);
    // B's 3 carried-forward visits arrive in his next week (same weekday)
    const nB = (await get(`/admin/plans/${plans.nextB!.id}`, sm1).expect(200)).body.data as Plan;
    expect(nB.items.filter((i) => i.source === 'CARRY_FORWARD' && i.date === shift(absDay, 7))).toHaveLength(3);

    // review fixes (§11.9): week Target / Planned / Actual / Gap from the frozen snapshots
    type Ach = {
      frozen: boolean;
      items: {
        typeCode: string;
        target: number | null;
        planned: number | null;
        actual: number | null;
        gap: number | null;
      }[];
    };
    const wkAch = (await get(`/admin/targets/achievement?periodId=${weekPeriodId}&userId=${ids.A}`, sm1).expect(200))
      .body.data as Ach;
    expect(wkAch.frozen).toBe(true);
    expect(wkAch.items.find((i) => i.typeCode === 'VISIT')).toMatchObject({ target: 20, actual: 15, gap: 5 });
    // H4: a late change after the closure never rewrites the frozen week (summary or achievement)
    await h.owner.$executeRaw`
      UPDATE visits SET status = 'COMPLETED' WHERE tenant_id = ${T.tenantId}::uuid AND user_id = ${ids.A}::uuid
         AND status = 'MISSED' AND planned_date BETWEEN ${shift(weekEnd, -6)}::date AND ${weekEnd}::date`;
    await h.app.get(PlanningMaintenanceJob).runTenant(T.tenantId, weekEnd, '23:45');
    const again = (await get(`/admin/planning/weeks/summary?periodId=${weekPeriodId}&userId=${ids.A}`, sm1).expect(200))
      .body.data;
    expect(again.employees.find((e: { userId: string }) => e.userId === ids.A)).toMatchObject({ completed: 15 });
    const wkAch2 = (await get(`/admin/targets/achievement?periodId=${weekPeriodId}&userId=${ids.A}`, sm1).expect(200))
      .body.data as Ach;
    expect(wkAch2.items.find((i) => i.typeCode === 'VISIT')).toMatchObject({ actual: 15 });
    // monthly Target / Planned / Actual / Gap for the executive (every item carries the four figures)
    const mAch = (
      await get(`/admin/targets/achievement?periodKind=MONTH&date=${weekEnd}&userId=${ids.A}`, sm1).expect(200)
    ).body.data as Ach;
    for (const i of mAch.items)
      expect(Object.keys(i)).toEqual(expect.arrayContaining(['target', 'planned', 'actual', 'gap']));
  });

  it('10. Org Admin inserts "Zone" between Regional and Area: last week keeps its structure; pending approval continues', async () => {
    const levels = (await get('/admin/hierarchy/trees/ORG_REPORTING/levels', head).expect(200)).body.data as {
      id: string;
      key: string;
    }[];
    const regionalLevel = levels.find((l) => l.key === 'MANAGER')!;
    const body = {
      operation: 'INSERT_MIDDLE_LEVEL',
      aboveLevelId: regionalLevel.id,
      level: { key: 'ZONE', labels: L('Zone') },
      grouping: [{ newNode: { code: 'ZN-W', name: 'West Zone' }, childNodeIds: [nodes.AREA1, nodes.AREA2] }],
      reason: 'P.2 zones',
    };
    const pv = (await send('post', '/admin/hierarchy/trees/ORG_REPORTING/restructure/preview', body, head).expect(200))
      .body.data;
    await send(
      'post',
      '/admin/hierarchy/trees/ORG_REPORTING/restructure/apply',
      { ...body, previewToken: pv.previewToken },
      head,
    ).expect(200);
    const now = (await get('/admin/hierarchy/trees/ORG_REPORTING/full', head).expect(200)).body.data;
    expect(now.levels.map((l: { key: string }) => l.key)).toContain('ZONE');
    const before = (await get(`/admin/hierarchy/trees/ORG_REPORTING/full?asOf=${shift(today, -1)}`, head).expect(200))
      .body.data;
    expect(before.nodes.map((x: { code: string }) => x.code)).not.toContain('ZN-W');
    // the closed week's frozen report is unchanged (same people, nodes and figures)
    const s = (await get(`/admin/planning/weeks/summary?periodId=${weekPeriodId}&userId=${ids.A}`, head).expect(200))
      .body.data;
    expect(s.frozen).toBe(true);
    expect(s.employees[0]).toMatchObject({ userId: ids.A, nodeId: nodes.EXA, planned: 20, completed: 15 });
    // the claim's second step (Sales Manager, two levels above A) still decides it after the restructure
    const sm = (await get(`/approvals/requests/${claimRequestId}`, sm1).expect(200)).body.data;
    expect(sm.steps[1].approvers).toEqual([expect.objectContaining({ userId: ids.SM1 })]);
    const ok = await h
      .http()
      .post(`${api}/approvals/requests/${claimRequestId}/actions`)
      .set(sm1.headers)
      .send({ action: 'APPROVE', version: sm.version, operationId: randomUUID(), comment: 'Within policy' })
      .expect(201);
    expect(ok.body.data).toMatchObject({ status: 'APPROVED' });
  });
});
