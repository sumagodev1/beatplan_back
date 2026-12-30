import { createHash, randomUUID } from 'node:crypto';
import type { IsoDay } from '../../src/common/dates.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { complianceRuleOf } from '../../src/tracking/compliance.js';
import { TrackingService } from '../../src/tracking/tracking.service.js';
import { decideProductive } from '../../src/visits/visit-execution.service.js';
import type { Harness, WebSession } from '../support/harness.js';
import { seedTestTenant } from '../support/harness.js';

/**
 * KPI-FIX (PHASE11_CONTRACT §2.10): the hand-calculated week. Source records only (visits, plan items, forms,
 * customers, exceptions, carry-forwards, placements) — never facts. Week Monday 2027-01-04 to Sunday 2027-01-10, "now"
 * Monday 2027-01-11 10:00 Asia/Kolkata. The expected numbers live in the spec, typed from §2.10.
 *
 * B3b builds the parts the daily and period facts need (plans, visits, forms, customers, structure); attendance,
 * tasks, approvals, tracking and claims come with B3c, targets and the score with B4a.
 */
/** §2.10 "Setting": the policy `visit.productiveRule` of the fixture; the real rule decides each visit. */
export const FIX_PRODUCTIVE_RULE = 'OUTCOME_OR_FORM' as const;

/** What the real rule says for a completed visit with these outcomes and with or without a submitted form. */
export const productiveBy = (h: Harness, tenantId: string, visitId: string, outcome: string | null, form: boolean) =>
  h.app
    .get(PrismaService)
    .withTenant(tenantId, (tx) => decideProductive(tx, FIX_PRODUCTIVE_RULE, outcome ? [outcome] : [], form, visitId));

export const FIX = {
  now: '2027-01-11T04:30:00.000Z',
  today: '2027-01-11' as IsoDay,
  timeZone: 'Asia/Kolkata',
  from: '2027-01-04' as IsoDay,
  to: '2027-01-10' as IsoDay,
  days: ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09', '2027-01-10'] as IsoDay[],
} as const;

const D = (day: string) => new Date(`${day}T00:00:00.000Z`);

/** Ids derived from the organization's code and a name ("user.A"): valid UUID form, stable within one organization. */
export function fixId(code: string, name: string): string {
  const h = createHash('sha1').update(`kpi-fix:${code}:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

export type KpiFix = Awaited<ReturnType<typeof buildKpiFix>>;

type Http = (
  s: WebSession,
  method: 'post',
  path: string,
  body: object,
) => Promise<{ status: number; body: { data?: { id?: string } } }>;

/**
 * Builds KPI-FIX in a new organization (prefix → its code). `post` sends an admin request (nodes are made through the
 * API, so the structure history is the real one).
 */
export async function buildKpiFix(
  h: Harness,
  prefix: string,
  admin: (T: { code: string; adminEmail: string }) => Promise<WebSession>,
  http: Http,
) {
  const T = await seedTestTenant(h, prefix);
  const tenantId = T.tenantId;
  const id = (name: string) => fixId(T.code, name);
  const o = h.owner;
  await o.tenant.update({ where: { id: tenantId }, data: { timezone: FIX.timeZone } });
  const session = await admin(T);

  // the seeded customers and visits are not part of the week (coverage would count them)
  await o.visit.updateMany({ where: { tenantId }, data: { deletedAt: new Date() } });
  await o.customer.updateMany({ where: { tenantId }, data: { deletedAt: new Date() } });

  // ── workflow states by category (data, never codes typed here) ──
  const wf = async (key: string, category: string) => {
    const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
    const s = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === category,
    )!;
    return { status: s.code, workflowVersion: w.version };
  };
  const visitDone = await wf('visit', 'DONE');
  const planLive = await wf('plan', 'IN_PROGRESS');
  const verDone = await wf('customer_verification', 'DONE');
  const verOpen = await wf('customer_verification', 'OPEN');

  // ── structure: Root > North, South; Area > T1, T2 ──
  const top = async (treeKey: string) =>
    (await o.hierarchyNode.findFirstOrThrow({ where: { tenantId, treeKey, parentId: null, deletedAt: null } })).id;
  const root = await top('ORG_REPORTING');
  const area = await top('TERRITORY');
  await o.hierarchyNode.update({ where: { id: root }, data: { code: 'ROOT', name: 'Root' } });
  await o.hierarchyNode.update({ where: { id: area }, data: { code: 'AREA', name: 'Area' } });
  const mk = async (treeKey: string, parentId: string, name: string) => {
    const code = name.toUpperCase();
    const r = await http(session, 'post', '/admin/hierarchy/nodes', {
      treeKey,
      parentId,
      code,
      name,
      reason: 'KPI-FIX',
    });
    if (r.status >= 300) throw new Error(`node ${code}: ${JSON.stringify(r.body)}`);
    return r.body.data!.id!;
  };
  const north = await mk('ORG_REPORTING', root, 'North');
  const south = await mk('ORG_REPORTING', root, 'South');
  const t1 = await mk('TERRITORY', area, 'T1');
  const t2 = await mk('TERRITORY', area, 'T2');

  // the API writes the structure from the real day on; the week must not depend on when the test runs
  await o.$executeRaw`UPDATE hierarchy_closure_history SET valid_from = '2026-11-01' WHERE tenant_id = ${tenantId}::uuid`;

  // ── people A, B, C and their places ──
  const person = async (name: string, n: number) => {
    const u = await o.user.create({
      data: {
        id: id(`user.${name}`),
        tenantId,
        employeeCode: `KFX-${name}`,
        name: `Person ${name}`,
        mobile: `90000000${n}0`,
        // created long before the week (the first working day is the later of joining and creation day, P11-B3C1)
        createdAt: new Date('2026-01-01T06:00:00Z'),
      },
    });
    return u.id;
  };
  const A = await person('A', 1);
  const B = await person('B', 2);
  const C = await person('C', 3);
  const place = (userId: string, treeKey: string, nodeId: string, from: string, to: string | null = null) =>
    o.nodeUserAssignment.create({
      data: {
        tenantId,
        treeKey,
        nodeId,
        userId,
        isPrimary: true,
        effectiveFrom: D(from),
        effectiveTo: to ? D(to) : null,
      },
    });
  await place(A, 'ORG_REPORTING', north, '2026-11-01');
  await place(B, 'ORG_REPORTING', north, '2026-11-01');
  await place(C, 'ORG_REPORTING', north, '2026-11-01', '2027-01-06');
  await place(C, 'ORG_REPORTING', south, '2027-01-07');
  await place(A, 'TERRITORY', t1, '2026-11-01');
  await place(B, 'TERRITORY', t1, '2026-11-01');
  await place(C, 'TERRITORY', t2, '2026-11-01');

  // ── customers (created long before the week; interval = visit_every_days) ──
  const customer = async (
    name: string,
    assigned: string | null,
    territory: string | null,
    every: number | null,
    extra: Record<string, unknown> = {},
  ) =>
    (
      await o.customer.create({
        data: {
          id: id(`customer.${name}`),
          tenantId,
          name,
          assignedUserId: assigned,
          territoryNodeId: territory,
          visitEveryDays: every,
          createdAt: new Date('2026-10-01T06:00:00Z'),
          ...extra,
        },
      })
    ).id;
  const c: Record<string, string> = {};
  const aEvery: [string, number | null][] = [
    ['c1', 7],
    ['c2', 7],
    ['c3', 7],
    ['c4', 7],
    ['c5', 14],
    ['c6', 14],
    ['c7', 14],
    ['c8', 30],
    ['c9', 30],
    ['c10', null],
  ];
  for (const [n, every] of aEvery) c[n] = await customer(n, A, n === 'c8' ? t2 : t1, every);
  for (const n of ['b1', 'b2', 'b3', 'b4']) c[n] = await customer(n, B, t1, 7);
  for (const n of ['e1', 'e2', 'e3', 'e4', 'e5']) c[n] = await customer(n, C, t2, 7);
  c.u1 = await customer('u1', null, t1, 7); // nobody assigned, never visited

  // ── visits and forms ──
  const visits: Record<string, string> = {};
  const visit = async (
    name: string,
    userId: string,
    cust: string,
    day: string,
    o2: { form?: boolean; outcome?: string; flags?: string[]; done?: boolean } = {},
  ) => {
    const vid = id(`visit.${name}`);
    const productive = o2.done === false ? false : await productiveBy(h, tenantId, vid, o2.outcome ?? null, !!o2.form);
    const v = await o.visit.create({
      data: {
        id: vid,
        tenantId,
        customerId: c[cust]!,
        userId,
        plannedDate: D(day),
        ...(o2.done === false ? { status: 'PLANNED', workflowVersion: visitDone.workflowVersion } : visitDone),
        completedAt: o2.done === false ? null : new Date(`${day}T08:00:00Z`),
        productive,
        outcome: o2.outcome ?? null,
        flags: o2.flags ?? [],
      },
    });
    visits[name] = v.id;
    return v.id;
  };
  const form = (visitId: string, userId: string, data: object, at: string) =>
    o.formSubmission.create({
      data: {
        tenantId,
        formKey: 'visit_capture',
        formVersion: 1,
        entityKey: 'visit',
        recordId: visitId,
        data,
        submittedBy: userId,
        operationId: randomUUID(),
        createdAt: new Date(at),
      },
    });
  // DONE visits before the week (the coverage rule reads the last one per customer)
  for (const [cust, day] of [
    ['c1', '2026-12-28'],
    ['c2', '2026-12-31'],
    ['c3', '2027-01-03'],
    ['c5', '2026-12-24'],
    ['c6', '2026-12-28'],
    ['c7', '2026-12-21'],
    ['c8', '2026-12-09'],
    ['c9', '2026-12-20'],
  ] as const)
    await visit(`before.${cust}`, A, cust, day);

  // ── planning periods and weekly plans ──
  const period = async (kind: string, start: string, end: string) => {
    const found = await o.planningPeriod.findFirst({ where: { tenantId, kind, startDate: D(start) } });
    return (
      found ?? (await o.planningPeriod.create({ data: { tenantId, kind, startDate: D(start), endDate: D(end) } }))
    ).id;
  };
  const week = await period('WEEK', FIX.from, FIX.to);
  const nextWeek = await period('WEEK', '2027-01-11', '2027-01-17');
  await period('MONTH', '2027-01-01', '2027-01-31');
  await period('MONTH', '2026-12-01', '2026-12-31');
  const plan = async (owner: string, periodId: string, node: string) =>
    (await o.plan.create({ data: { tenantId, periodId, kind: 'WEEK', ownerUserId: owner, nodeId: node, ...planLive } }))
      .id;
  const planOf = { A: await plan(A, week, north), B: await plan(B, week, north), C: await plan(C, week, north) };
  const nextOf = {
    A: await plan(A, nextWeek, north),
    B: await plan(B, nextWeek, north),
    C: await plan(C, nextWeek, south),
  };
  const items: Record<string, string> = {};
  const item = async (
    name: string,
    planId: string,
    userId: string,
    day: string,
    state: string,
    cust: string | null,
    o2: { visit?: string; origin?: string; type?: string } = {},
  ) => {
    const i = await o.planItem.create({
      data: {
        id: id(`item.${name}`),
        tenantId,
        planId,
        userId,
        date: D(day),
        itemType: o2.type ?? 'VISIT',
        state,
        customerId: cust ? c[cust]! : null,
        visitId: o2.visit ?? null,
        originItemId: o2.origin ?? null,
      },
    });
    items[name] = i.id;
    if (o2.visit) await o.visit.update({ where: { id: o2.visit }, data: { planItemId: i.id } });
    return i.id;
  };
  const carry = async (
    name: string,
    from: string,
    userId: string,
    day: string,
    cust: string,
    nextPlan: string,
    exceptionId: string | null,
  ) => {
    const to = await item(`${name}.next`, nextPlan, userId, '2027-01-12', 'PLANNED', cust, { origin: from });
    await o.carryForwardRecord.create({
      data: {
        tenantId,
        decision: 'CARRY_FORWARD',
        originItemId: from,
        fromItemId: from,
        toItemId: to,
        exceptionId,
        customerId: c[cust]!,
        originalUserId: userId,
        originalDate: D(day),
        originalPeriodId: week,
        newUserId: userId,
        newDate: D('2027-01-12'),
        newPeriodId: nextWeek,
        chainCount: 1,
        actorUserId: T.managerId,
        createdAt: new Date('2027-01-06T06:00:00Z'),
      },
    });
  };

  // A — 9 planned once: Mon c1, Tue c2, Tue c3 (missed, carried on Wednesday), Thu c4 (follow-up of Wednesday's
  // rescheduled item), Thu c5, Sat c8, Sat c1, Thu c3 missed, Sat c2 pending; Wed c7 cancelled; two activities
  await item('A.mon.c1', planOf.A, A, '2027-01-04', 'EXECUTED', 'c1', {
    visit: await visit('A.mon.c1', A, 'c1', '2027-01-04', { form: true, outcome: 'ORDER' }),
  });
  await form(visits['A.mon.c1']!, A, { orderValue: 1200.5 }, '2027-01-04T09:00:00Z');
  await item('A.tue.c2', planOf.A, A, '2027-01-05', 'EXECUTED', 'c2', {
    visit: await visit('A.tue.c2', A, 'c2', '2027-01-05', { form: true, outcome: 'ORDER' }),
  });
  await form(visits['A.tue.c2']!, A, { orderValue: 800 }, '2027-01-05T09:00:00Z');
  await form(visits['A.tue.c2']!, A, { orderValue: 750 }, '2027-01-05T11:00:00Z'); // submitted again: the latest counts
  const aMissed = await item('A.tue.c3', planOf.A, A, '2027-01-05', 'CARRIED_FORWARD', 'c3');
  const ex = await o.exceptionEvent.create({
    data: {
      tenantId,
      kind: 'MISSED',
      userId: A,
      date: D('2027-01-05'),
      source: 'SYSTEM',
      planItemId: aMissed,
      customerId: c.c3!,
      status: 'ACTIONED',
      actionedAt: new Date('2027-01-06T06:00:00Z'),
    },
  });
  await carry('A.tue.c3', aMissed, A, '2027-01-05', 'c3', nextOf.A, ex.id);
  const resched = await item('A.wed.c4', planOf.A, A, '2027-01-06', 'RESCHEDULED', 'c4');
  await item('A.thu.c4', planOf.A, A, '2027-01-07', 'EXECUTED', 'c4', {
    origin: resched,
    visit: await visit('A.thu.c4', A, 'c4', '2027-01-07', { form: true, outcome: 'ORDER' }),
  });
  await form(visits['A.thu.c4']!, A, { orderValue: 450.25 }, '2027-01-07T09:00:00Z');
  await item('A.thu.c5', planOf.A, A, '2027-01-07', 'EXECUTED', 'c5', {
    visit: await visit('A.thu.c5', A, 'c5', '2027-01-07', { form: true, outcome: 'COLLECTION' }),
  });
  await form(visits['A.thu.c5']!, A, { collectionAmount: 2000 }, '2027-01-07T10:00:00Z');
  await item('A.sat.c8', planOf.A, A, '2027-01-09', 'EXECUTED', 'c8', {
    visit: await visit('A.sat.c8', A, 'c8', '2027-01-09', { form: true, outcome: 'NO_ORDER' }), // completed form
  });
  await form(visits['A.sat.c8']!, A, { remarks: 'shelf checked' }, '2027-01-09T09:00:00Z');
  await item('A.sat.c1', planOf.A, A, '2027-01-09', 'EXECUTED', 'c1', {
    visit: await visit('A.sat.c1', A, 'c1', '2027-01-09', { outcome: 'NO_ORDER' }),
  });
  await item('A.thu.c3', planOf.A, A, '2027-01-07', 'MISSED', 'c3');
  await item('A.sat.c2', planOf.A, A, '2027-01-09', 'PENDING', 'c2');
  await item('A.wed.c7', planOf.A, A, '2027-01-06', 'CANCELLED', 'c7');
  await item('A.act1', planOf.A, A, '2027-01-05', 'EXECUTED', null, { type: 'ACTIVITY' });
  await item('A.act2', planOf.A, A, '2027-01-08', 'PLANNED', null, { type: 'ACTIVITY' });
  // unplanned: c6 and c10 done; c9 rejected (kept, never counted)
  await visit('A.unpl.c6', A, 'c6', '2027-01-06', { outcome: 'NO_ORDER' });
  await visit('A.unpl.c10', A, 'c10', '2027-01-08', { outcome: 'NO_ORDER' });
  await visit('A.unpl.c9', A, 'c9', '2027-01-08', {
    flags: ['UNPLANNED_REJECTED'],
    outcome: 'ORDER',
  });

  // B — 6 planned: Mon b1 (order 1 000), Tue b2, Sat b1 done; Wed b3 and Wed b2 missed; Thu b2 pending; one activity
  await item('B.mon.b1', planOf.B, B, '2027-01-04', 'EXECUTED', 'b1', {
    visit: await visit('B.mon.b1', B, 'b1', '2027-01-04', { form: true, outcome: 'ORDER' }),
  });
  await form(visits['B.mon.b1']!, B, { orderValue: 1000 }, '2027-01-04T09:00:00Z');
  await item('B.tue.b2', planOf.B, B, '2027-01-05', 'EXECUTED', 'b2', {
    visit: await visit('B.tue.b2', B, 'b2', '2027-01-05', { outcome: 'NO_ORDER' }),
  });
  await item('B.sat.b1', planOf.B, B, '2027-01-09', 'EXECUTED', 'b1', {
    visit: await visit('B.sat.b1', B, 'b1', '2027-01-09', { outcome: 'NO_ORDER' }),
  });
  await item('B.wed.b3', planOf.B, B, '2027-01-06', 'MISSED', 'b3');
  await item('B.wed.b2', planOf.B, B, '2027-01-06', 'MISSED', 'b2');
  await item('B.thu.b2', planOf.B, B, '2027-01-07', 'PENDING', 'b2');
  await item('B.act1', planOf.B, B, '2027-01-06', 'EXECUTED', null, { type: 'ACTIVITY' });

  // C — North Mon–Wed: e1, e2 (form), e3 (order 500 + collection 1 500) done, e4 missed. South Thu–Sat: e1, e3
  // (order 300) done, e2 carried forward from pending, e4 pending; unplanned e4 on Thursday
  await item('C.mon.e1', planOf.C, C, '2027-01-04', 'EXECUTED', 'e1', {
    visit: await visit('C.mon.e1', C, 'e1', '2027-01-04', { outcome: 'NO_ORDER' }),
  });
  await item('C.tue.e2', planOf.C, C, '2027-01-05', 'EXECUTED', 'e2', {
    visit: await visit('C.tue.e2', C, 'e2', '2027-01-05', { form: true, outcome: 'NO_ORDER' }),
  });
  await form(visits['C.tue.e2']!, C, { remarks: 'feedback' }, '2027-01-05T09:00:00Z');
  await item('C.wed.e3', planOf.C, C, '2027-01-06', 'EXECUTED', 'e3', {
    visit: await visit('C.wed.e3', C, 'e3', '2027-01-06', { form: true, outcome: 'ORDER' }),
  });
  await form(visits['C.wed.e3']!, C, { orderValue: 500, collectionAmount: 1500 }, '2027-01-06T09:00:00Z');
  await item('C.wed.e4', planOf.C, C, '2027-01-06', 'MISSED', 'e4');
  await item('C.thu.e1', planOf.C, C, '2027-01-07', 'EXECUTED', 'e1', {
    visit: await visit('C.thu.e1', C, 'e1', '2027-01-07', { outcome: 'NO_ORDER' }),
  });
  await item('C.sat.e3', planOf.C, C, '2027-01-09', 'EXECUTED', 'e3', {
    visit: await visit('C.sat.e3', C, 'e3', '2027-01-09', { form: true, outcome: 'ORDER' }),
  });
  await form(visits['C.sat.e3']!, C, { orderValue: 300 }, '2027-01-09T09:00:00Z');
  const cPending = await item('C.thu.e2', planOf.C, C, '2027-01-07', 'CARRIED_FORWARD', 'e2');
  await carry('C.thu.e2', cPending, C, '2027-01-07', 'e2', nextOf.C, null);
  await item('C.sat.e4', planOf.C, C, '2027-01-09', 'PENDING', 'e4');
  await visit('C.unpl.e4', C, 'e4', '2027-01-07', { outcome: 'NO_ORDER' });

  // ── new customers (no person, no interval, no class: coverage untouched) ──
  const created = async (name: string, by: string, at: string, status: string | null, verified: string[]) => {
    const cid = await customer(name, null, null, null, {
      createdBy: by,
      createdAt: new Date(at),
      verificationStatus: status,
    });
    let v = 2;
    for (const when of verified)
      await o.customerHistory.create({
        data: { tenantId, customerId: cid, version: v++, action: 'VERIFIED', source: 'WEB', createdAt: new Date(when) },
      });
    return cid;
  };
  await created('n1', A, '2026-12-30T06:00:00Z', verDone.status, ['2027-01-03T18:40:00Z']);
  await created('n2', A, '2027-01-05T06:00:00Z', verOpen.status, []);
  await created('n3', A, '2027-01-06T06:00:00Z', null, []);
  await created('n4', A, '2027-01-08T06:00:00Z', verDone.status, ['2027-01-10T18:40:00Z']);
  await created('n5', A, '2026-12-20T06:00:00Z', verDone.status, ['2026-12-28T06:00:00Z', '2027-01-06T06:00:00Z']);
  await created('n6', C, '2027-01-05T06:00:00Z', verDone.status, ['2027-01-07T06:00:00Z']);

  return {
    T,
    tenantId,
    session,
    users: { A, B, C },
    nodes: { root, north, south, area, t1, t2 },
    customers: c,
    visits,
    items,
    periods: { week, nextWeek },
    plans: { ...planOf },
    visitDone,
  };
}

/**
 * Step 2 of §2.10 (late data, before the closure): B's pending visit of Thursday arrives completed, productive through
 * a completed form, without order or collection; its customer was already visited in the week.
 */
export async function lateVisitOfB(h: Harness, f: KpiFix) {
  const o = h.owner;
  const v = await o.visit.create({
    data: {
      id: fixId(f.T.code, 'visit.B.thu.b2.late'),
      tenantId: f.tenantId,
      customerId: f.customers.b2!,
      userId: f.users.B,
      plannedDate: D('2027-01-07'),
      ...f.visitDone,
      completedAt: new Date('2027-01-11T03:00:00Z'),
      productive: await productiveBy(h, f.tenantId, fixId(f.T.code, 'visit.B.thu.b2.late'), 'NO_ORDER', true),
      outcome: 'NO_ORDER',
      planItemId: f.items['B.thu.b2']!,
    },
  });
  await o.planItem.update({ where: { id: f.items['B.thu.b2']! }, data: { state: 'EXECUTED', visitId: v.id } });
  await o.formSubmission.create({
    data: {
      tenantId: f.tenantId,
      formKey: 'visit_capture',
      formVersion: 1,
      entityKey: 'visit',
      recordId: v.id,
      data: { remarks: 'late' },
      submittedBy: f.users.B,
      operationId: randomUUID(),
    },
  });
  return v.id;
}

export type KpiFixP = Awaited<ReturnType<typeof buildKpiFixP>>;

/**
 * KPI-FIX-P (§2.10 v2.4): joiner J, leaver L, own daily plans of P, weekly plan with daily copies and a joint visit of
 * Q, in an organization of its own (same week, "now", time zone and productive rule as KPI-FIX). Root > East, West;
 * every customer belongs to the territory V1, where nobody has a place.
 */
export async function buildKpiFixP(
  h: Harness,
  prefix: string,
  admin: (T: { code: string; adminEmail: string }) => Promise<WebSession>,
  http: Http,
) {
  const T = await seedTestTenant(h, prefix);
  const tenantId = T.tenantId;
  const id = (name: string) => fixId(T.code, name);
  const o = h.owner;
  await o.tenant.update({ where: { id: tenantId }, data: { timezone: FIX.timeZone } });
  const session = await admin(T);
  await o.visit.updateMany({ where: { tenantId }, data: { deletedAt: new Date() } });
  await o.customer.updateMany({ where: { tenantId }, data: { deletedAt: new Date() } });

  const wf = async (key: string, category: string) => {
    const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
    const s = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === category,
    )!;
    return { status: s.code, workflowVersion: w.version };
  };
  const visitDone = await wf('visit', 'DONE');
  const planLive = await wf('plan', 'IN_PROGRESS');
  const planOpen = await wf('plan', 'OPEN');
  const verDone = await wf('customer_verification', 'DONE');

  const top = async (treeKey: string) =>
    (await o.hierarchyNode.findFirstOrThrow({ where: { tenantId, treeKey, parentId: null, deletedAt: null } })).id;
  const root = await top('ORG_REPORTING');
  const area = await top('TERRITORY');
  const mk = async (treeKey: string, parentId: string, code: string) => {
    const r = await http(session, 'post', '/admin/hierarchy/nodes', {
      treeKey,
      parentId,
      code,
      name: code,
      reason: 'KPI-FIX-P',
    });
    if (r.status >= 300) throw new Error(`node ${code}: ${JSON.stringify(r.body)}`);
    return r.body.data!.id!;
  };
  const east = await mk('ORG_REPORTING', root, 'EAST');
  const west = await mk('ORG_REPORTING', root, 'WEST');
  const v1 = await mk('TERRITORY', area, 'V1');

  const person = async (name: string, n: number) =>
    (
      await o.user.create({
        data: {
          id: id(`user.${name}`),
          tenantId,
          employeeCode: `KFP-${name}`,
          name: `Person ${name}`,
          mobile: `91000000${n}0`,
          createdAt: new Date('2026-01-01T06:00:00Z'),
        },
      })
    ).id;
  const J = await person('J', 1);
  const L = await person('L', 2);
  const P = await person('P', 3);
  const Q = await person('Q', 4);
  const place = (userId: string, nodeId: string, from: string, to: string | null = null) =>
    o.nodeUserAssignment.create({
      data: {
        id: id(`place.${userId}.${from}`),
        tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId,
        userId,
        isPrimary: true,
        effectiveFrom: D(from),
        effectiveTo: to ? D(to) : null,
      },
    });
  await place(J, east, '2027-01-06');
  const lPlace = await place(L, east, '2026-11-01', '2027-01-06');
  await place(P, east, '2026-11-01');
  await place(Q, west, '2026-11-01');

  // ten customers of V1, interval 7, no visit before the week; l1 and l2 were L's until the end of 6 January
  const c: Record<string, string> = {};
  const customer = async (name: string, assigned: string | null, extra: Record<string, unknown> = {}) =>
    (c[name] = (
      await o.customer.create({
        data: {
          id: id(`customer.${name}`),
          tenantId,
          name,
          assignedUserId: assigned,
          territoryNodeId: v1,
          visitEveryDays: 7,
          createdAt: new Date('2026-10-01T06:00:00Z'),
          ...extra,
        },
      })
    ).id);
  await customer('l1', J);
  await customer('l2', null);
  for (const n of ['l3', 'l4']) await customer(n, J);
  for (const n of ['p1', 'p2', 'p3']) await customer(n, P);
  for (const n of ['q1', 'q2', 'q3']) await customer(n, Q);
  const handOver = new Date('2027-01-06T18:30:00Z'); // 7 January 00:00 in Kolkata
  for (const [n, after] of [
    ['l1', J],
    ['l2', null],
  ] as const) {
    await o.customerAssignment.create({
      data: {
        tenantId,
        customerId: c[n]!,
        userId: L,
        territoryNodeId: v1,
        validFrom: new Date('2026-10-01T06:00:00Z'),
        validTo: handOver,
      },
    });
    // as the transfer writes it: the next row holds the territory even when nobody takes the customer over
    await o.customerAssignment.create({
      data: { tenantId, customerId: c[n]!, userId: after, territoryNodeId: v1, validFrom: handOver, validTo: null },
    });
  }

  // ── periods and plans ──
  const period = async (kind: string, start: string, end: string) => {
    const found = await o.planningPeriod.findFirst({ where: { tenantId, kind, startDate: D(start) } });
    return (
      found ?? (await o.planningPeriod.create({ data: { tenantId, kind, startDate: D(start), endDate: D(end) } }))
    ).id;
  };
  const week = await period('WEEK', FIX.from, FIX.to);
  await period('WEEK', '2027-01-11', '2027-01-17');
  await period('MONTH', '2027-01-01', '2027-01-31');
  const day = (d: string) => period('DAY', d, d);
  const plan = async (
    owner: string,
    periodId: string,
    node: string,
    kind = 'WEEK',
    state = planLive,
    origin: string | null = null,
  ) =>
    (await o.plan.create({ data: { tenantId, periodId, kind, ownerUserId: owner, nodeId: node, origin, ...state } }))
      .id;
  const planOf = {
    L: await plan(L, week, east),
    J: await plan(J, week, east),
    Q: await plan(Q, week, west),
    'P.mon': await plan(P, await day('2027-01-04'), east, 'DAY', planLive, 'OWN'),
    'P.tue': await plan(P, await day('2027-01-05'), east, 'DAY', planLive, 'OWN'),
    'P.wed': await plan(P, await day('2027-01-06'), east, 'DAY', planOpen, 'OWN'),
  };

  const visits: Record<string, string> = {};
  const items: Record<string, string> = {};
  const visit = async (name: string, userId: string, cust: string, d: string, outcome: string, form: object | null) => {
    const vid = id(`visit.${name}`);
    await o.visit.create({
      data: {
        id: vid,
        tenantId,
        customerId: c[cust]!,
        userId,
        plannedDate: D(d),
        ...visitDone,
        completedAt: new Date(`${d}T08:00:00Z`),
        productive: await productiveBy(h, tenantId, vid, outcome, !!form),
        outcome,
      },
    });
    if (form)
      await o.formSubmission.create({
        data: {
          tenantId,
          formKey: 'visit_capture',
          formVersion: 1,
          entityKey: 'visit',
          recordId: vid,
          data: form,
          submittedBy: userId,
          operationId: randomUUID(),
          createdAt: new Date(`${d}T09:00:00Z`),
        },
      });
    return (visits[name] = vid);
  };
  const item = async (
    name: string,
    planId: string,
    userId: string,
    d: string,
    state: string,
    cust: string,
    o2: { visit?: string; source?: string } = {},
  ) => {
    const i = await o.planItem.create({
      data: {
        id: id(`item.${name}`),
        tenantId,
        planId,
        userId,
        date: D(d),
        itemType: 'VISIT',
        state,
        customerId: c[cust]!,
        visitId: o2.visit ?? null,
        sourceItemId: o2.source ?? null,
      },
    });
    if (o2.visit) await o.visit.update({ where: { id: o2.visit }, data: { planItemId: i.id } });
    return (items[name] = i.id);
  };

  // L (weekly plan; open visits stay with L, hand-over KEEP)
  await item('L.mon.l1', planOf.L, L, '2027-01-04', 'EXECUTED', 'l1', {
    visit: await visit('L.mon.l1', L, 'l1', '2027-01-04', 'ORDER', { orderValue: 500 }),
  });
  await item('L.wed.l2', planOf.L, L, '2027-01-06', 'EXECUTED', 'l2', {
    visit: await visit('L.wed.l2', L, 'l2', '2027-01-06', 'NO_ORDER', null),
  });
  await item('L.thu.l2', planOf.L, L, '2027-01-07', 'PENDING', 'l2');
  await item('L.fri.l3', planOf.L, L, '2027-01-08', 'PLANNED', 'l3');
  // J (weekly plan)
  await item('J.wed.l3', planOf.J, J, '2027-01-06', 'EXECUTED', 'l3', {
    visit: await visit('J.wed.l3', J, 'l3', '2027-01-06', 'COLLECTION', { collectionAmount: 300 }),
  });
  await item('J.thu.l1', planOf.J, J, '2027-01-07', 'MISSED', 'l1');
  await item('J.sat.l1', planOf.J, J, '2027-01-09', 'EXECUTED', 'l1', {
    visit: await visit('J.sat.l1', J, 'l1', '2027-01-09', 'NO_ORDER', null),
  });
  // P (own daily plans; Wednesday's is not approved)
  await item('P.mon.p1', planOf['P.mon'], P, '2027-01-04', 'EXECUTED', 'p1', {
    visit: await visit('P.mon.p1', P, 'p1', '2027-01-04', 'ORDER', { orderValue: 250 }),
  });
  await item('P.mon.p2', planOf['P.mon'], P, '2027-01-04', 'MISSED', 'p2');
  await item('P.tue.p2', planOf['P.tue'], P, '2027-01-05', 'EXECUTED', 'p2', {
    visit: await visit('P.tue.p2', P, 'p2', '2027-01-05', 'NO_ORDER', null),
  });
  await item('P.wed.p3', planOf['P.wed'], P, '2027-01-06', 'PLANNED', 'p3');
  // Q (weekly plan and its published daily copies); Tuesday is a joint visit with P
  const qMon = await item('Q.mon.q1', planOf.Q, Q, '2027-01-04', 'EXECUTED', 'q1', {
    visit: await visit('Q.mon.q1', Q, 'q1', '2027-01-04', 'ORDER', { orderValue: 1000 }),
  });
  const qTue = await item('Q.tue.q2', planOf.Q, Q, '2027-01-05', 'EXECUTED', 'q2', {
    visit: await visit('Q.tue.q2', Q, 'q2', '2027-01-05', 'NO_ORDER', { remarks: 'joint' }),
  });
  const qWed = await item('Q.wed.q1', planOf.Q, Q, '2027-01-06', 'PENDING', 'q1');
  for (const [d, src, st, cust] of [
    ['2027-01-04', qMon, 'EXECUTED', 'q1'],
    ['2027-01-05', qTue, 'EXECUTED', 'q2'],
    ['2027-01-06', qWed, 'PENDING', 'q1'],
  ] as const) {
    const copy = await plan(Q, await day(d), west, 'DAY', planLive, null);
    await item(`Q.copy.${d}`, copy, Q, d, st, cust, { source: src });
  }
  for (const [userId, role] of [
    [Q, 'PRIMARY'],
    [P, 'JOINT'],
  ] as const)
    await o.visitParticipant.create({
      data: { tenantId, visitId: visits['Q.tue.q2']!, userId, role, joinedAt: new Date('2027-01-05T07:30:00Z') },
    });

  // new customers of L: w1 without verification on 6 January; w2 created on 5 January, verified on 8 January
  await customer('w1', null, {
    territoryNodeId: null,
    visitEveryDays: null,
    createdBy: L,
    createdAt: new Date('2027-01-06T06:00:00Z'),
    verificationStatus: null,
  });
  await customer('w2', null, {
    territoryNodeId: null,
    visitEveryDays: null,
    createdBy: L,
    createdAt: new Date('2027-01-05T06:00:00Z'),
    verificationStatus: verDone.status,
  });
  await o.customerHistory.create({
    data: {
      tenantId,
      customerId: c.w2!,
      version: 2,
      action: 'VERIFIED',
      source: 'WEB',
      createdAt: new Date('2027-01-08T06:00:00Z'),
    },
  });

  return {
    T,
    tenantId,
    session,
    users: { J, L, P, Q },
    nodes: { root, east, west, area, v1 },
    customers: c,
    visits,
    items,
    plans: planOf,
    places: { L: lPlace.id },
    periods: { week },
    planLive,
  };
}

/** IST wall-clock time of an organization day (KPI-FIX is in Asia/Kolkata). */
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

/**
 * KPI-FIX, the B3c sources (§2.10 v2.3): attendance (days, approved leave, the Friday holiday, the Sunday off),
 * tasks, approval requests, expense claims, daily summaries (distance) and raw positions (tracking minutes) of A, B
 * and C in the week. States by workflow category or transition (data); attendance codes by their kind.
 *
 * Day split (§2.10 gives the week totals; the days are this fixture's choice):
 * - tracking expected / tracked minutes: A Mon 540/500, Tue 500/450, Wed 240/200, Fri 120/90, Sat 600/560;
 *   B Mon 480/480, Wed 240/120, Thu 480/300; C Mon–Wed 500/400 each, Thu 300/75, Sat 300/75.
 * - distance: A Mon 12.345, Tue 8.100, Wed 15.250, Sat 4.305; B Mon 10.500, Wed 6.250, Thu 9.750;
 *   C Mon 8.000, Tue 7.000, Wed 5.000, Thu 5.125.
 * - tasks (due day): A Mon closed on time, Tue closed on time, Wed closed on 11 Jan (late), Thu open, Sat open,
 *   Thu cancelled; B Mon and Thu closed on time; C Tue open, Thu closed on time, Sat open.
 * - approvals (decided day): A Mon 90 min approved, Tue 30 approved, Thu 240 rejected, one cancelled, one open;
 *   B Wed 60 approved; C Fri 600 approved.
 * - claims (item day): A Mon 350 claimed / 300 approved, Tue 250.50 without approved amount, 3 Jan 400 (outside),
 *   a claim of 500 on Wed not decided; B Thu 120; C Tue 210, Thu 90.
 */
export async function addKpiFixB3c(h: Harness, f: KpiFix) {
  const o = h.owner;
  const tenantId = f.tenantId;
  const { A, B, C } = f.users;
  const id = (name: string) => fixId(f.T.code, name);

  // ── people may mark attendance (the role of the field employees) ──
  const role = await o.role.findFirstOrThrow({
    where: { tenantId, deletedAt: null, permissionKeys: { has: 'att.record.mark' } },
    orderBy: { createdAt: 'asc' },
  });
  for (const u of [A, B, C]) await o.userRole.create({ data: { tenantId, userId: u, roleId: role.id } });

  // ── calendar: Sunday off, Friday 8 January a holiday (default calendar of the organization) ──
  const cal = await o.calendar.findFirstOrThrow({ where: { tenantId, isDefault: true, deletedAt: null } });
  await o.weeklyOff.deleteMany({ where: { calendarId: cal.id } });
  await o.weeklyOff.create({
    data: { tenantId, calendarId: cal.id, weekday: 7, weeks: [], halfDay: false, effectiveFrom: D('2026-01-01') },
  });
  await o.holiday.create({
    data: {
      tenantId,
      calendarId: cal.id,
      date: D('2027-01-08'),
      name: 'KPI-FIX holiday',
      labels: {},
      typeCode: 'NATIONAL',
      optional: false,
    },
  });

  // ── attendance codes by kind (masters, never typed) ──
  const kinds = await o.$queryRaw<{ code: string; kind: string }[]>`
    SELECT mv.code, mv.metadata ->> 'kind' AS kind FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
     WHERE ml.tenant_id = ${tenantId}::uuid AND ml.key = 'attendance_status' AND mv.deleted_at IS NULL
     ORDER BY mv.sort_order NULLS LAST, mv.code`;
  const code = (kind: string) => {
    const k = kinds.find((x) => x.kind === kind);
    if (!k) throw new Error(`no attendance status of kind ${kind}`);
    return k.code;
  };
  const att = (
    userId: string,
    day: string,
    kind: string,
    inOut: [string, string] | null,
    x: { late?: number; checkOut?: boolean; source?: string; note?: string; also?: string[] } = {},
  ) =>
    o.attendanceDay.create({
      data: {
        id: id(`attendance.${userId}.${day}`),
        tenantId,
        userId,
        date: D(day),
        statusCode: code(kind),
        statusCodes: [code(kind), ...(x.also ?? []).map(code)],
        checkInAt: inOut ? ist(day, inOut[0]) : null,
        checkOutAt: inOut && x.checkOut !== false ? ist(day, inOut[1]) : null,
        lateMinutes: x.late ?? null,
        workedMinutes: inOut
          ? Math.round((ist(day, inOut[1]).getTime() - ist(day, inOut[0]).getTime()) / 60_000)
          : null,
        source: x.source ?? 'SYNC',
        note: x.note ?? null,
      },
    });
  // the rows the app writes on days off: HOLIDAY / WEEKLY_OFF by the day close (source CALENDAR), LEAVE by the
  // approval (leave.service markDays: source LEAVE, note HALF_DAY for a half day) — B's full leave on Tuesday has no
  // row on purpose (approved leave without a register row counts as leave, P11-B3C1 c)
  for (const u of [B, C]) await att(u, '2027-01-08', 'HOLIDAY', null, { source: 'CALENDAR' });
  for (const u of [A, B, C]) await att(u, '2027-01-10', 'WEEKLY_OFF', null, { source: 'CALENDAR' });
  await att(B, '2027-01-09', 'LEAVE', null, { source: 'LEAVE', note: 'HALF_DAY' });
  // A: present, late, half day, absent, worked the holiday, present
  await att(A, '2027-01-04', 'PRESENT', ['09:00', '18:00']);
  await att(A, '2027-01-05', 'LATE', ['09:40', '18:00'], { late: 40 });
  await att(A, '2027-01-06', 'HALF_DAY', ['09:00', '13:00']);
  await att(A, '2027-01-07', 'ABSENT', null);
  // worked on the holiday: the app keeps HOLIDAY beside the status of the check-in
  await att(A, '2027-01-08', 'PRESENT', ['10:00', '12:00'], { also: ['HOLIDAY'] });
  await att(A, '2027-01-09', 'PRESENT', ['08:30', '18:30']);
  // B: present, full leave, half-day leave worked (afternoon), present, half-day leave without check-in
  await att(B, '2027-01-04', 'PRESENT', ['09:00', '17:00']);
  await att(B, '2027-01-06', 'PRESENT', ['13:30', '17:30']);
  await att(B, '2027-01-07', 'PRESENT', ['09:00', '17:00']);
  // C: present Mon–Thu (left early on Thursday), Saturday checked in and closed ABSENT
  await att(C, '2027-01-04', 'PRESENT', ['09:00', '17:20']);
  await att(C, '2027-01-05', 'PRESENT', ['09:00', '17:20']);
  await att(C, '2027-01-06', 'PRESENT', ['09:00', '17:20']);
  await att(C, '2027-01-07', 'PRESENT', ['09:00', '14:00'], { also: ['EARLY_EXIT'] });
  await att(C, '2027-01-09', 'ABSENT', ['09:00', '14:00']);
  const leaveType = (
    await o.$queryRaw<{ code: string }[]>`
      SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.tenant_id = ${tenantId}::uuid AND ml.key = 'leave_type' AND mv.deleted_at IS NULL
       ORDER BY mv.sort_order NULLS LAST, mv.code LIMIT 1`
  )[0]!.code;
  const leave = (day: string, x: { fromHalf?: string; toHalf?: string; days: number }) =>
    o.leaveRequest.create({
      data: {
        id: id(`leave.${day}`),
        tenantId,
        userId: B,
        typeCode: leaveType,
        fromDate: D(day),
        toDate: D(day),
        fromHalf: x.fromHalf ?? null,
        toHalf: x.toHalf ?? null,
        days: x.days,
        dayList: [],
        status: 'APPROVED',
        reason: 'KPI-FIX',
        decidedAt: ist('2027-01-01', '10:00'),
      },
    });
  await leave('2027-01-05', { days: 1 });
  await leave('2027-01-06', { toHalf: 'FIRST', days: 0.5 });
  await leave('2027-01-09', { fromHalf: 'SECOND', days: 0.5 });

  // ── tracking: raw positions that give the tracked minutes of §2.10 (the interval of the policy) ──
  const policies = await h.app
    .get(PrismaService)
    .withTenant(tenantId, (tx) => h.app.get(TrackingService).policiesOf(tx, tenantId, [A, B, C]));
  const track = async (userId: string, day: string, from: string, expected: number, tracked: number) => {
    const s = complianceRuleOf(policies.get(userId)!).intervalSec / 60; // minutes
    if (tracked < 2 * s || tracked > expected) throw new Error(`tracked ${tracked} needs at least ${2 * s} minutes`);
    // samples every s minutes from the opening, the last at tracked − 2 s; the time after it counts 2 s (the cap)
    const span = tracked - 2 * s;
    const at: number[] = [];
    for (let m = 0; m < span; m += s) at.push(m);
    at.push(span);
    const start = ist(day, from).getTime();
    await o.locationSample.createMany({
      data: [...new Set(at)].map((m) => ({
        tenantId,
        userId,
        recordedAt: new Date(start + m * 60_000),
        recordedOn: D(day),
        lat: 18.52 + m / 100_000,
        lng: 73.85,
        accuracyM: 10,
      })),
    });
  };
  await track(A, '2027-01-04', '09:00', 540, 500);
  await track(A, '2027-01-05', '09:40', 500, 450);
  await track(A, '2027-01-06', '09:00', 240, 200);
  await track(A, '2027-01-08', '10:00', 120, 90);
  await track(A, '2027-01-09', '08:30', 600, 560);
  await track(B, '2027-01-04', '09:00', 480, 480);
  await track(B, '2027-01-06', '13:30', 240, 120);
  await track(B, '2027-01-07', '09:00', 480, 300);
  for (const d of ['2027-01-04', '2027-01-05', '2027-01-06']) await track(C, d, '09:00', 500, 400);
  await track(C, '2027-01-07', '09:00', 300, 75);
  await track(C, '2027-01-09', '09:00', 300, 75);
  const summary = (userId: string, day: string, km: number) =>
    o.locationDailySummary.create({
      data: { tenantId, userId, date: D(day), distanceKm: km, samples: 1, computedAt: ist(day, '23:30') },
    });
  for (const [u, d, km] of [
    [A, '2027-01-04', 12.345],
    [A, '2027-01-05', 8.1],
    [A, '2027-01-06', 15.25],
    [A, '2027-01-09', 4.305],
    [B, '2027-01-04', 10.5],
    [B, '2027-01-06', 6.25],
    [B, '2027-01-07', 9.75],
    [C, '2027-01-04', 8],
    [C, '2027-01-05', 7],
    [C, '2027-01-06', 5],
    [C, '2027-01-07', 5.125],
  ] as const)
    await summary(u, d, km);

  // ── tasks (states by category of the published task workflow) ──
  const wfDef = async (key: string) => {
    const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
    return {
      version: w.version,
      def: w.definition as {
        states: { code: string; category: string; initial?: boolean }[];
        transitions: { from: string; action: string; to: string }[];
      },
    };
  };
  const tw = await wfDef('task');
  const tState = (cat: string) => tw.def.states.find((s) => s.category === cat)!.code;
  const batchId = id('task.batch');
  let tn = 0;
  const task = (userId: string, day: string, cat: string, closedAt: Date | null = null) =>
    o.task.create({
      data: {
        id: id(`task.${++tn}`),
        tenantId,
        batchId,
        title: `KPI-FIX task ${tn}`,
        categoryCode: 'GENERAL',
        dueAt: ist(day, '17:00'),
        assigneeUserId: userId,
        status: tState(cat),
        workflowVersion: tw.version,
        closedAt,
        createdAt: ist('2027-01-01', '09:00'),
      },
    });
  await task(A, '2027-01-04', 'DONE', ist('2027-01-04', '16:00'));
  await task(A, '2027-01-05', 'DONE', ist('2027-01-05', '12:00'));
  await task(A, '2027-01-06', 'DONE', new Date('2027-01-11T03:00:00Z'));
  await task(A, '2027-01-07', 'OPEN');
  await task(A, '2027-01-09', 'OPEN');
  await task(A, '2027-01-07', 'CANCELLED');
  await task(B, '2027-01-04', 'DONE', ist('2027-01-04', '15:00'));
  await task(B, '2027-01-07', 'DONE', ist('2027-01-07', '15:00'));
  await task(C, '2027-01-05', 'OPEN');
  await task(C, '2027-01-07', 'DONE', ist('2027-01-07', '11:00'));
  await task(C, '2027-01-09', 'OPEN');

  // ── approval requests of the requester (decided day, minutes from creation) ──
  let an = 0;
  const approval = (userId: string, status: string, created: Date, decided: Date | null) =>
    o.approvalRequest.create({
      data: {
        id: id(`approval.${++an}`),
        tenantId,
        ruleKey: 'kpi_fix',
        ruleVersion: 1,
        entityKey: 'leave_request',
        recordId: id(`approval.record.${an}`),
        recordVersion: 1,
        action: 'submit',
        requesterUserId: userId,
        status: status as never,
        stepCount: 1,
        createdAt: created,
        decidedAt: decided,
      },
    });
  await approval(A, 'APPROVED', ist('2027-01-04', '09:00'), ist('2027-01-04', '10:30'));
  await approval(A, 'APPROVED', ist('2027-01-05', '11:00'), ist('2027-01-05', '11:30'));
  await approval(A, 'REJECTED', ist('2027-01-07', '10:00'), ist('2027-01-07', '14:00'));
  await approval(A, 'CANCELLED', ist('2027-01-06', '10:00'), ist('2027-01-06', '11:00'));
  await approval(A, 'PENDING', ist('2027-01-06', '10:00'), null);
  await approval(B, 'APPROVED', ist('2027-01-06', '09:00'), ist('2027-01-06', '10:00'));
  await approval(C, 'APPROVED', ist('2027-01-08', '08:00'), ist('2027-01-08', '18:00'));

  // ── expense claims: the state an approval reaches (transition data) ──
  const ew = await wfDef('expense_claim');
  const after = (action: string) => ew.def.transitions.find((t) => t.action === action)!.to;
  let cn = 0;
  const claim = async (
    userId: string,
    status: string,
    approved: number | null,
    items: [string, number, number | null][],
  ) => {
    const cid = id(`claim.${++cn}`);
    await o.expenseClaim.create({
      data: {
        id: cid,
        tenantId,
        number: `KFX-${cn}`,
        userId,
        periodFrom: D('2027-01-01'),
        periodTo: D('2027-01-10'),
        status,
        workflowVersion: ew.version,
        currency: 'INR',
        totalAmount: items.reduce((a, i) => a + i[1], 0),
        approvedAmount: approved,
        submittedAt: ist('2027-01-10', '09:00'),
        decidedAt: approved == null ? null : ist('2027-01-10', '12:00'),
      },
    });
    for (const [k, [day, amount, ok]] of items.entries())
      await o.expenseItem.create({
        data: {
          tenantId,
          claimId: cid,
          typeCode: 'TRAVEL',
          date: D(day),
          amount,
          approvedAmount: ok,
          sortOrder: k,
        },
      });
  };
  await claim(A, after('approve'), 950.5, [
    ['2027-01-04', 350, 300],
    ['2027-01-05', 250.5, null],
    ['2027-01-03', 400, 400],
  ]);
  await claim(A, after('submit'), null, [['2027-01-06', 500, null]]);
  await claim(B, after('approve'), 120, [['2027-01-07', 120, 120]]);
  await claim(C, after('approve'), 300, [
    ['2027-01-05', 210, 210],
    ['2027-01-07', 90, 90],
  ]);
}

export type ViewerGrant = {
  scope: 'REPORTING_SUBTREE' | 'TERRITORY_SUBTREE' | 'OWN' | 'ORG';
  keys: string[];
  depth?: number;
};
/** Keys of a manager who may see every figure of KPI-FIX. */
export const FIX_MANAGER_KEYS = [
  'portal.org.access',
  'dashboard.team.view',
  'visit.record.view',
  'plan.record.view',
  'customer.record.view',
  'att.record.view',
  'task.record.view',
  'approval.inbox.view',
  'exp.claim.view',
  'target.record.view',
  'gps.timeline.view',
];

/** Somebody who looks at the figures: places (`from` = first day) and one role per grant; password DEMO_PASSWORD. */
export async function addFixViewer(
  h: Harness,
  f: KpiFix,
  v: { name: string; mobile: string; places: [tree: string, nodeId: string, from?: string][]; grants: ViewerGrant[] },
) {
  const { tenantId } = f;
  const o = h.owner;
  const id = fixId(f.T.code, `viewer.${v.name}`);
  await o.user.create({
    data: {
      id,
      tenantId,
      employeeCode: `KFX-V-${v.name.replace(/\W/g, '').toUpperCase()}`,
      name: v.name,
      mobile: v.mobile,
      status: 'ACTIVE',
      createdAt: new Date('2026-01-01T06:00:00Z'),
    },
  });
  for (const [treeKey, nodeId, from] of v.places)
    await o.nodeUserAssignment.create({
      data: { tenantId, treeKey, nodeId, userId: id, isPrimary: true, effectiveFrom: D(from ?? '2026-11-01') },
    });
  await grantFix(h, f, id, v.grants);
  return id;
}

/** Password and roles, also for A, B and C. */
export async function grantFix(h: Harness, f: KpiFix, userId: string, grants: ViewerGrant[]) {
  const { tenantId } = f;
  const o = h.owner;
  const known = await o.userCredential.findFirstOrThrow({ where: { tenantId } });
  await o.userCredential.create({ data: { tenantId, userId, passwordHash: known.passwordHash } });
  for (const [n, g] of grants.entries()) {
    const key = `KFX_${userId.slice(0, 8).toUpperCase()}_${n}`;
    const role = await o.role.create({
      data: {
        tenantId,
        key,
        name: key,
        status: 'ACTIVE',
        dataScope: g.scope,
        scopeMaxDepth: g.depth ?? null,
        permissionKeys: g.keys,
        calculatedChannel: 'BOTH',
        confirmedChannel: 'BOTH',
      },
    });
    await o.userRole.create({ data: { tenantId, userId, roleId: role.id } });
  }
  await o.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
}

/** Targets of §2.10 for the week, in force: North sales with A's share, B's and A's visits, A's new customers, C's 0. */
export async function addFixTargets(h: Harness, f: KpiFix) {
  const { tenantId } = f;
  const o = h.owner;
  const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key: 'target', isPublished: true } });
  const make = async (nodeId: string, typeCode: string, value: number, shares: [userId: string, value: number][]) => {
    const t = await o.target.create({
      data: {
        tenantId,
        periodId: f.periods.week,
        nodeId,
        typeCode,
        value,
        status: 'PUBLISHED',
        workflowVersion: w.version,
      },
    });
    for (const [userId, share] of shares)
      await o.targetAllocation.create({ data: { tenantId, targetId: t.id, userId, value: share } });
  };
  const type = async (kpi: string) => {
    const all = await o.masterValue.findMany({ where: { tenantId, list: { key: 'target_type' } } });
    return all.find((x) => (x.metadata as { kpiKey?: string }).kpiKey === kpi)!.code;
  };
  const types = {
    sales: await type('sales_value'),
    visits: await type('completed_visits'),
    customers: await type('new_customers'),
  };
  await make(f.nodes.north, types.sales, 6000, [[f.users.A, 3200]]);
  await make(f.nodes.south, types.sales, 0, [[f.users.C, 0]]);
  await make(f.nodes.north, types.visits, 13, [
    [f.users.A, 8],
    [f.users.B, 5],
  ]);
  await make(f.nodes.north, types.customers, 1, [[f.users.A, 1]]);
  return types;
}
