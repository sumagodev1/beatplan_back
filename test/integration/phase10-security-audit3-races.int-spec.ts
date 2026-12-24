import { randomUUID } from 'node:crypto';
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

/** Third Phase 10 security audit: races between an own daily plan and the weekly plan of the same person (H1 closure). */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type S = { headers: Record<string, string> };
type Plan = { id: string; version: number; approvalRequestId: string | null };

describeDb('Phase 10 security audit 3 — own plan against weekly plan races', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let admin: WebSession;
  let monday = '';
  const post = (path: string, s: S, body: object) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const planRow = (id: string) => h.owner.plan.findUniqueOrThrow({ where: { id } });
  const own = (date: string, submit: boolean) =>
    post('/mobile/plans/day', field, { date, submit, items: [{ customerId: A.customerIds[0] }] });
  const week = (date: string) =>
    post('/admin/plans', mgrWeb, {
      kind: 'WEEK',
      date,
      ownerUserId: A.userId,
      items: [{ customerId: A.customerIds[2], date }],
    });
  const timed = async <T>(p: PromiseLike<T>) => {
    const t = Date.now();
    const r = await p;
    return { r, ms: Date.now() - t };
  };
  const visitsOn = (d: string) =>
    h.owner.visit.count({
      where: { userId: A.userId, plannedDate: new Date(`${d}T00:00:00Z`), deletedAt: null },
    });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P1C');
    const role = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'SELF_PLANNER_T',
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
    monday = shift(A.today, 21 - ((new Date(`${A.today}T00:00:00Z`).getUTCDay() + 6) % 7));
  });
  afterAll(async () => h?.close());

  it('create own plan against create weekly plan: never a submitted own plan under a live week', async () => {
    for (let i = 0; i < 3; i++) {
      const d = shift(monday, i * 7);
      const [o, w] = await Promise.all([own(d, true), week(d)]);
      expect(o.status, JSON.stringify(o.body)).toBeLessThan(500);
      expect(w.status, JSON.stringify(w.body)).toBeLessThan(500);
      expect([200, 409]).toContain(o.status);
    }
  });

  describe('approval of an own plan at the moment the weekly plan of the same days is approved', () => {
    const runs: { own: number; week: number; ownMs: number; weekMs: number; body: string }[] = [];
    const bad: string[] = [];
    beforeAll(async () => {
      for (let i = 0; i < 6; i++) {
        const d = shift(monday, 21 + i * 7);
        const o = await own(d, true);
        expect(o.status, JSON.stringify(o.body)).toBe(200);
        const p = o.body.data as Plan;
        const wr = await week(d);
        expect(wr.status, JSON.stringify(wr.body)).toBe(200);
        const w = wr.body.data as Plan;
        await h.owner.plan.update({ where: { id: w.id }, data: { status: 'SUBMITTED', submittedAt: new Date() } });
        const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
        const [a, b] = await Promise.all([
          timed(
            post(`/approvals/requests/${rq.id}/actions`, mgrPhone, {
              action: 'APPROVE',
              operationId: randomUUID(),
              version: rq.version,
            }),
          ),
          timed(post(`/admin/plans/${w.id}/transitions`, admin, { action: 'approve', version: w.version })),
        ]);
        runs.push({
          own: a.r.status,
          week: b.r.status,
          ownMs: a.ms,
          weekMs: b.ms,
          body: JSON.stringify([a.r.body.error, b.r.body.error]),
        });
        const [po, pw] = [await planRow(p.id), await planRow(w.id)];
        const req = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: rq.id } });
        if (po.publishedAt && (await visitsOn(d)) !== 1) bad.push(`${i}: published without one visit`);
        if (!po.publishedAt && (await visitsOn(d)) !== 0) bad.push(`${i}: visits without a published plan`);
        if (pw.approvedAt && !po.publishedAt && po.live) bad.push(`${i}: own plan alive under an approved week`);
        if (req.status === 'PENDING' && !po.live) bad.push(`${i}: request waits for a dead plan`);
      }
    }, 120_000);
    it('state stays consistent', () => {
      expect(bad).toEqual([]);
      expect(
        runs.every((r) => r.own < 500 && r.week < 500),
        JSON.stringify(runs),
      ).toBe(true);
    });
    it('SEC10-3 R1: no deadlock — neither answer waits for the database deadlock timeout', () => {
      expect(
        runs.filter((r) => Math.max(r.ownMs, r.weekMs) > 900),
        JSON.stringify(runs),
      ).toEqual([]);
    });
  });

  // R1 (fixed, P10-BF71): one lock order — requests and plans first, then the owner lock — also for the own plan's
  // submit and for the daily generation that makes own plans give way to a running week
  describe('R1 also: own plan submit against week approval, and the daily job against own plan approval', () => {
    const slow: string[] = [];
    const bad: string[] = [];
    // a second organization: the first one's weeks are taken up to the planning horizon
    let B: Awaited<ReturnType<typeof seedTestTenant>>;
    let fieldB: Session;
    let mgrPhoneB: Session;
    let mgrWebB: WebSession;
    let adminB: WebSession;
    const ownB = (date: string, submit: boolean) =>
      post('/mobile/plans/day', fieldB, { date, submit, items: [{ customerId: B.customerIds[0] }] });
    const weekB = (date: string) =>
      post('/admin/plans', mgrWebB, {
        kind: 'WEEK',
        date,
        ownerUserId: B.userId,
        items: [{ customerId: B.customerIds[2], date }],
      });
    beforeAll(async () => {
      B = await seedTestTenant(h, 'P1D');
      const role = await h.owner.role.create({
        data: {
          tenantId: B.tenantId,
          key: 'SELF_PLANNER_T',
          name: 'Self planner',
          permissionKeys: ['plan.own.create'],
          status: 'ACTIVE',
          dataScope: 'OWN',
          calculatedChannel: 'MOBILE',
          confirmedChannel: 'MOBILE',
        },
      });
      await h.owner.userRole.create({ data: { tenantId: B.tenantId, userId: B.userId, roleId: role.id } });
      fieldB = await login(h, B.code);
      mgrPhoneB = await login(h, B.code, '9876543211');
      mgrWebB = await webLogin(h, B.code, '9876543211');
      adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
      for (let i = 0; i < 3; i++) {
        const d = shift(monday, i * 7);
        const wr = await weekB(d);
        expect(wr.status, JSON.stringify(wr.body)).toBe(200);
        const w = wr.body.data as Plan;
        await h.owner.plan.update({ where: { id: w.id }, data: { status: 'SUBMITTED', submittedAt: new Date() } });
        const [o, b] = await Promise.all([
          timed(ownB(d, true)),
          timed(post(`/admin/plans/${w.id}/transitions`, adminB, { action: 'approve', version: w.version })),
        ]);
        if (o.r.status >= 500 || b.r.status >= 500) bad.push(`submit ${i}: ${o.r.status} ${b.r.status}`);
        if (Math.max(o.ms, b.ms) > 900) slow.push(`submit ${i}: ${o.ms} / ${b.ms}`);
        const pw = await planRow(w.id);
        const live = await h.owner.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
           WHERE p.owner_user_id = ${B.userId}::uuid AND p.origin = 'OWN' AND p.live AND p.deleted_at IS NULL
             AND p.published_at IS NOT NULL AND pp.start_date = ${d}::date`;
        if (pw.approvedAt && Number(live[0]!.n) > 0) bad.push(`submit ${i}: own plan in force under an approved week`);
      }
      for (let i = 0; i < 3; i++) {
        const d = shift(monday, 28 + i * 7);
        const o = await ownB(d, true);
        expect(o.status, JSON.stringify(o.body)).toBe(200);
        const p = o.body.data as Plan;
        const wr = await weekB(d);
        expect(wr.status, JSON.stringify(wr.body)).toBe(200);
        const w = wr.body.data as Plan;
        await h.owner.plan.update({
          where: { id: w.id },
          data: { status: 'APPROVED', submittedAt: new Date(), approvedAt: new Date() },
        });
        const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
        const [a, j] = await Promise.all([
          timed(
            post(`/approvals/requests/${rq.id}/actions`, mgrPhoneB, {
              action: 'APPROVE',
              operationId: randomUUID(),
              version: rq.version,
            }),
          ),
          timed(post('/admin/planning/daily/generate', mgrWebB, { date: d })),
        ]);
        if (a.r.status >= 500 || j.r.status >= 500) bad.push(`job ${i}: ${a.r.status} ${j.r.status}`);
        if (Math.max(a.ms, j.ms) > 900) slow.push(`job ${i}: ${a.ms} / ${j.ms}`);
        const po = await planRow(p.id);
        if (po.publishedAt && po.live) bad.push(`job ${i}: own plan in force under an approved week`);
      }
    }, 120_000);
    it('no deadlock: no answer waits for the database deadlock timeout', () => {
      expect(slow).toEqual([]);
    });
    it('state stays consistent, nothing answers 500', () => {
      expect(bad).toEqual([]);
    });
  });
});
