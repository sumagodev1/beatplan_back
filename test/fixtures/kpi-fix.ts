import { createHash, randomUUID } from 'node:crypto';
import type { IsoDay } from '../../src/common/dates.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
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
  const mk = async (treeKey: string, parentId: string, code: string) => {
    const r = await http(session, 'post', '/admin/hierarchy/nodes', {
      treeKey,
      parentId,
      code,
      name: code,
      reason: 'KPI-FIX',
    });
    if (r.status >= 300) throw new Error(`node ${code}: ${JSON.stringify(r.body)}`);
    return r.body.data!.id!;
  };
  const north = await mk('ORG_REPORTING', root, 'NORTH');
  const south = await mk('ORG_REPORTING', root, 'SOUTH');
  const t1 = await mk('TERRITORY', area, 'T1');
  const t2 = await mk('TERRITORY', area, 'T2');

  // ── people A, B, C and their places ──
  const person = async (name: string, n: number) => {
    const u = await o.user.create({
      data: {
        id: id(`user.${name}`),
        tenantId,
        employeeCode: `KFX-${name}`,
        name: `Person ${name}`,
        mobile: `90000000${n}0`,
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
