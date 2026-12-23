import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * PHASE10_CONTRACT §11.11 — server causes found by simulator run 2, part 2 (PHASE10_TEST_REPORT2.md §4): N3 the
 * requester's decided notification (what, when, decision, reason; link to their own item), N4 the stops of a daily plan
 * in its approval detail, N6 a rejected weekly plan (reason in the notification, reachable on the phone), approval
 * title parts, a planned visit's day in the customer timeline, and the first day "Plan my day" may offer.
 * (N2 — the visit form's submissions list — is proven in phase10-sim2-fixes.)
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type S = { headers: Record<string, string> };
type Plan = { id: string; status: string; version: number; approvalRequestId: string | null };
type OwnDay = { firstDay: string | null; lockTime: string; todayLocked: boolean; horizonEnd: string };

describeDb('Phase 10 — simulator run 2 part 2 server fixes', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let admin: WebSession;
  let dispatcher: OutboxDispatcher;

  const req = (method: 'get' | 'post', path: string, s: S, body?: object) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body ? r.send(body) : r;
  };
  const mine = async (date?: string) =>
    (await req('get', `/mobile/plans${date ? `?date=${date}` : ''}`, field).expect(200)).body.data as {
      week: unknown;
      day: unknown;
      closedWeek: Record<string, unknown> | null;
      closedDay: Record<string, unknown> | null;
      ownDay: OwnDay | null;
    };
  const withLockTime = async <T>(hhmm: string, fn: () => Promise<T>): Promise<T> => {
    const os = await h.owner.orgSettings.findUniqueOrThrow({ where: { tenantId: A.tenantId } });
    const saved = os.planning as Prisma.InputJsonValue;
    await h.owner.orgSettings.update({
      where: { tenantId: A.tenantId },
      data: { planning: { ...((os.planning ?? {}) as Record<string, unknown>), lockTime: hhmm } },
    });
    try {
      return await fn();
    } finally {
      await h.owner.orgSettings.update({ where: { tenantId: A.tenantId }, data: { planning: saved } });
    }
  };
  const notes = (templateKey: string) =>
    h.owner.notification.findMany({ where: { tenantId: A.tenantId, userId: A.userId, templateKey } });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'SP2');
    const role = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'SELF_PLANNER_SP2',
        name: 'Self planner',
        permissionKeys: ['plan.own.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.userId, roleId: role.id } });
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    dispatcher = h.app.get(OutboxDispatcher);
  });
  afterAll(async () => h?.close());

  describe('"Plan my day": the first plannable day', () => {
    it('after the lock time today is not offered; every day before the offered one is refused, the offered one works', async () => {
      await withLockTime('00:00', async () => {
        const own = (await mine()).ownDay!;
        const os = await h.owner.orgSettings.findUniqueOrThrow({ where: { tenantId: A.tenantId } });
        const ahead = Number((os.planning as { daysAhead?: number }).daysAhead ?? 7);
        expect(own).toMatchObject({ lockTime: '00:00', todayLocked: true, horizonEnd: shift(A.today, ahead) });
        expect(own.firstDay! > A.today).toBe(true);
        for (let d = A.today; d < own.firstDay!; d = shift(d, 1)) {
          const r = await req('post', '/mobile/plans/day', field, {
            date: d,
            items: [{ customerId: A.customerIds[0] }],
          });
          expect([400, 409], `${d}: ${JSON.stringify(r.body)}`).toContain(r.status);
        }
        const made = await req('post', '/mobile/plans/day', field, {
          date: own.firstDay,
          items: [{ customerId: A.customerIds[0] }],
        });
        expect(made.status, JSON.stringify(made.body)).toBe(200);
        // that day has a plan now: the next free day is offered
        expect((await mine()).ownDay!.firstDay! > own.firstDay!).toBe(true);
      });
    });

    it('before the lock time today counts again (when it is free); without plan.own.create nothing is offered', async () => {
      await withLockTime('23:59', async () => {
        const own = (await mine()).ownDay!;
        const now = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        }).format(new Date());
        if (now < '23:59') expect(own.todayLocked).toBe(false);
        expect(own.firstDay! >= A.today).toBe(true);
      });
      expect((await req('get', '/mobile/plans', mgrPhone).expect(200)).body.data.ownDay).toBeNull();
    });
  });

  describe('N4 + N3 + title parts — an own daily plan through the approval inbox', () => {
    let plan: Plan;
    let day = '';

    it('the approver sees the stops in order (customer, area, purpose, time); the requester too; a rule manager not', async () => {
      day = (await withLockTime('00:00', async () => (await mine()).ownDay!.firstDay))!;
      const r = await req('post', '/mobile/plans/day', field, {
        date: day,
        submit: true,
        items: [
          { customerId: A.customerIds[1], sequence: 2, purposeCode: 'COLLECTION' },
          { customerId: A.customerIds[0], sequence: 1, purposeCode: 'ORDER', timeFrom: '10:30', timeTo: '11:00' },
        ],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      plan = r.body.data as Plan;
      expect(plan.approvalRequestId).not.toBeNull();
      const customers = await h.owner.customer.findMany({ where: { id: { in: A.customerIds.slice(0, 2) } } });
      const name = (id: string) => customers.find((c) => c.id === id)!.name;
      for (const s of [mgrWeb, mgrPhone, field]) {
        const d = (await req('get', `/approvals/requests/${plan.approvalRequestId}`, s).expect(200)).body.data;
        expect(d.planStopsTruncated).toBe(false);
        expect(d.planStops).toEqual([
          expect.objectContaining({
            date: day,
            sequence: 1,
            customerId: A.customerIds[0],
            customerName: name(A.customerIds[0]!),
            purposeCode: 'ORDER',
            timeFrom: '10:30',
            timeTo: '11:00',
          }),
          expect.objectContaining({
            date: day,
            sequence: 2,
            customerId: A.customerIds[1],
            customerName: name(A.customerIds[1]!),
            purposeCode: 'COLLECTION',
            timeFrom: null,
          }),
        ]);
        expect(Object.keys(d.planStops[0]).sort()).toEqual(
          [
            'areaName',
            'city',
            'customerCode',
            'customerId',
            'customerName',
            'date',
            'itemId',
            'purposeCode',
            'sequence',
            'timeFrom',
            'timeTo',
          ].sort(),
        );
        expect(d.titleParts).toEqual({
          personName: 'Field User',
          customerName: null,
          number: null,
          periodKind: 'DAY',
          text: null,
        });
      }
      // a rule manager outside the request sees metadata only
      const hidden = (await req('get', `/approvals/requests/${plan.approvalRequestId}`, admin).expect(200)).body.data;
      expect(hidden.record.dataSource).toBe('HIDDEN');
      expect(hidden.planStops).toBeNull();
    });

    it('the inbox item carries the title parts too (old title kept)', async () => {
      const items = (await req('get', '/approvals/inbox?box=mine', mgrWeb).expect(200)).body.data as {
        id: string;
        title: string;
        titleParts: Record<string, unknown>;
      }[];
      const it = items.find((x) => x.id === plan.approvalRequestId)!;
      expect(it.title).toContain('Field User');
      expect(it.titleParts).toMatchObject({ personName: 'Field User', periodKind: 'DAY', text: null });
    });

    it('rejected with a reason: the requester hears what, which day, the decision and why — and opens their own plan', async () => {
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: plan.approvalRequestId! } });
      const r = await req('post', `/approvals/requests/${rq.id}/actions`, mgrPhone, {
        action: 'REJECT',
        operationId: randomUUID(),
        version: rq.version,
        comment: 'Visit the new outlets first',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      await dispatcher.drain(new Date(), { tenantId: A.tenantId });
      const [n] = await notes('approval.decided');
      expect(n, 'approval.decided for the requester').toBeDefined();
      const [y, m, d] = day.split('-');
      expect(n!.body).toContain('Visit the new outlets first');
      expect(n!.body).toContain(`${d}/${m}/${y}`);
      expect(n!.body).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(n!.link).toEqual({ route: 'plans', params: { id: plan.id, date: day, requestId: rq.id } });
      // the phone shows the closed plan with the reason for that day
      const p = await mine(day);
      expect(p.day).toBeNull();
      expect(p.closedDay).toMatchObject({
        id: plan.id,
        kind: 'DAY',
        status: 'REJECTED',
        periodStart: day,
        periodEnd: day,
        reason: 'Visit the new outlets first',
      });
      const mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
      expect(p.closedDay!.decidedBy).toMatchObject({ id: mgrId });
      // no second, reason-less owner notice
      expect(await notes('plan.rejected')).toEqual([]);
    });
  });

  describe('N6 — a weekly plan rejected without an approval rule', () => {
    it('the owner is told why, and the phone shows the rejected week with its reason', async () => {
      await h.owner.approvalRule.updateMany({
        where: { tenantId: A.tenantId, key: 'plan_weekly_manager' },
        data: { status: 'INACTIVE' },
      });
      try {
        const date = shift(A.today, 7);
        let p = (
          await req('post', '/admin/plans', admin, {
            kind: 'WEEK',
            date,
            ownerUserId: A.userId,
            items: [{ customerId: A.customerIds[2], date }],
          }).expect(200)
        ).body.data as Plan;
        p = (
          await req('post', `/admin/plans/${p.id}/transitions`, admin, { action: 'submit', version: p.version }).expect(
            200,
          )
        ).body.data as Plan;
        p = (
          await req('post', `/admin/plans/${p.id}/transitions`, mgrWeb, {
            action: 'reject',
            version: p.version,
            comment: 'Two outlets are missing',
          }).expect(200)
        ).body.data as Plan;
        expect(p.status).toBe('REJECTED');
        await dispatcher.drain(new Date(), { tenantId: A.tenantId });
        const [n] = await notes('plan.rejected');
        expect(n!.body).toContain('Two outlets are missing');
        const row = await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } });
        const start = (await h.owner.planningPeriod.findUniqueOrThrow({ where: { id: row.periodId } })).startDate
          .toISOString()
          .slice(0, 10);
        expect(n!.link).toEqual({ route: 'plans', params: { id: p.id, date: start } });
        const m = await mine(date);
        expect(m.week).toBeNull();
        expect(m.closedWeek).toMatchObject({
          id: p.id,
          kind: 'WEEK',
          status: 'REJECTED',
          reason: 'Two outlets are missing',
        });
      } finally {
        await h.owner.approvalRule.updateMany({
          where: { tenantId: A.tenantId, key: 'plan_weekly_manager' },
          data: { status: 'ACTIVE' },
        });
      }
    });
  });

  describe('customer timeline — a planned visit has a day, not a time', () => {
    it('dateOnly + date until the visit starts; a started visit has its time', async () => {
      const v = await h.owner.visit.findUniqueOrThrow({ where: { id: A.visitIds[0]! } });
      const items = async () =>
        (await req('get', `/mobile/customers/${v.customerId}/timeline?limit=100`, mgrPhone).expect(200)).body.data
          .items as {
          refId: string;
          at: string;
          dateOnly: boolean;
          date: string | null;
        }[];
      const planned = (await items()).find((i) => i.refId === v.id)!;
      expect(planned).toMatchObject({ dateOnly: true, date: v.plannedDate.toISOString().slice(0, 10) });
      const at = new Date();
      await h.owner.visit.update({ where: { id: v.id }, data: { checkInAt: at } });
      try {
        expect((await items()).find((i) => i.refId === v.id)).toMatchObject({
          dateOnly: false,
          date: null,
          at: at.toISOString(),
        });
      } finally {
        await h.owner.visit.update({ where: { id: v.id }, data: { checkInAt: null } });
      }
    });
  });
});
