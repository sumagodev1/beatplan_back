import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Phase 8 close-out coverage (coordinator request after the audit close-out):
 * - planning.maintenance job: explicit step order, per-step failure isolation, module-off skip, one runner per
 *   organization (session lock contention), manual run scoped to one organization;
 * - plan change requests: create / list / decide / cancel / apply, with conflicts (pending, decided, stale version,
 *   plan changed since the request), re-approval through the engine (approve, reject, cancel), auto-apply when the
 *   organization does not re-approve, same-day rules, commitment re-check, self-approval and scope refusals.
 * The organization's week is pinned so today is the week's first day (any run weekday), 7 working days.
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type Item = { id: string; date: string; customerId: string; state: string };
type Plan = { id: string; status: string; version: number; items: Item[] };
type Cr = {
  id: string;
  status: string;
  version: number;
  approvalRequestId: string | null;
  appliedVersion: number | null;
};

describeDb('Phase 8 close-out — planning job steps and plan change requests', () => {
  let h: Harness;
  const send = (path: string, body: object, s: { headers: Record<string, string> }) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: { headers: Record<string, string> }) => h.http().get(`${api}${path}`).set(s.headers);

  /** Tenant with today = first day of its week, 7 working days, approval rules off; customers to the field user. */
  async function org(prefix: string, pos = 1) {
    const t = await seedTestTenant(h, prefix, { customers: 12 });
    const admin = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
    const mgr = await webLogin(h, t.code, '9876543211');
    const isoDow = new Date(`${t.today}T00:00:00Z`).getUTCDay() || 7;
    const st = (await get('/admin/org-settings', admin).expect(200)).body.data;
    await h
      .http()
      .patch(`${api}/admin/org-settings`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({
        weekStart: ((isoDow - pos + 7) % 7) + 1,
        workingDays: [1, 2, 3, 4, 5, 6, 7],
        version: st.version,
        reason: 'test week',
      })
      .expect(200);
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: t.tenantId } });
    await h.owner.approvalRule.updateMany({ where: { tenantId: t.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.visit.updateMany({ where: { tenantId: t.tenantId }, data: { status: 'CANCELLED' } });
    await h.owner.customer.updateMany({ where: { id: { in: t.customerIds } }, data: { assignedUserId: t.userId } });
    return { t, admin, mgr, today: t.today };
  }
  const policy = (tenantId: string, p: Record<string, unknown>) =>
    h.owner.tenant.update({ where: { id: tenantId }, data: { policyDefaults: p as never } });
  const ruleOn = (tenantId: string, entityKey: string) =>
    h.owner.approvalRule.updateMany({ where: { tenantId, entityKey }, data: { status: 'ACTIVE' } });

  /** Approved WEEK plan of the field user (approval by policy off). */
  async function approvedWeek(o: Awaited<ReturnType<typeof org>>, items: [string, string][]): Promise<Plan> {
    const before = (await h.owner.tenant.findUniqueOrThrow({ where: { id: o.t.tenantId } })).policyDefaults;
    await policy(o.t.tenantId, { ...(before as object), beat: { approvalRequired: false } });
    const p = (
      await send(
        '/admin/plans',
        {
          kind: 'WEEK',
          date: o.today,
          ownerUserId: o.t.userId,
          items: items.map(([customerId, date]) => ({ itemType: 'VISIT', customerId, date })),
        },
        o.admin,
      ).expect(200)
    ).body.data as Plan;
    const r = (
      await send(`/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, o.admin).expect(200)
    ).body.data as Plan;
    expect(r.status).toBe('APPROVED');
    await policy(o.t.tenantId, before as Record<string, unknown>);
    return r;
  }
  const planNow = async (id: string, s: WebSession) =>
    (await get(`/admin/plans/${id}`, s).expect(200)).body.data as Plan;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  // ───────────────────────────── planning.maintenance job ─────────────────────────────

  describe('planning job', () => {
    let job: PlanningMaintenanceJob;
    let target = '';
    let failing = false;
    const ran: string[] = [];

    beforeAll(() => {
      job = h.app.get(PlanningMaintenanceJob);
      // probes act only for the organization under test; registered out of order on purpose
      const probe = (key: string, order: number, modules?: string[]) =>
        job.addStep({
          key,
          order,
          modules,
          run: async (tx, tenantId): Promise<Record<string, number>> => {
            if (tenantId !== target) return {};
            ran.push(key);
            if (key === 'boom' && failing) throw new Error('probe failure');
            // the step runs inside the organization's RLS transaction
            const n = await tx.planningPeriod.count();
            return { [`probe_${key}`]: 1, probePeriodsSeen: n > 0 ? 1 : 0 };
          },
        });
      probe('late', 75);
      probe('boom', 45);
      probe('early', 5);
      probe('afterPeriods', 15);
      probe('needsPlanning', 35, ['beat_planning']);
    });

    it('steps run by their order (not registration), each in its own transaction; a failure is isolated', async () => {
      const o = await org('P8JA');
      target = o.t.tenantId;
      ran.length = 0;
      failing = true;
      const r = await job.runTenant(o.t.tenantId, o.today, '10:00');
      expect(ran).toEqual(['early', 'afterPeriods', 'needsPlanning', 'boom', 'late']);
      // 'boom' failed (rolled back, counted); the steps after it still ran
      expect(r.stepsFailed).toBe(1);
      expect(r.probe_late).toBe(1);
      expect(r.probe_boom).toBeUndefined();
      // the built-in steps ran too (periods before 'afterPeriods', which sees them)
      expect(r.periods).toBeGreaterThanOrEqual(0);
      expect(r.probePeriodsSeen).toBeGreaterThanOrEqual(1);
      expect(r).toHaveProperty('dailyPlans');
      failing = false;
      const again = await job.runTenant(o.t.tenantId, o.today, '10:30');
      expect(again.stepsFailed).toBeUndefined();
    });

    it('module off: steps that need it are skipped, the others still run', async () => {
      const o = await org('P8JB');
      target = o.t.tenantId;
      await h.owner.tenantEntitlementOverride.create({
        data: { tenantId: o.t.tenantId, featureKey: 'beat_planning', enabled: false, reason: 'job test' },
      });
      await h.owner.tenant.update({ where: { id: o.t.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      ran.length = 0;
      const r = await job.runTenant(o.t.tenantId, o.today, '10:00');
      expect(ran).not.toContain('needsPlanning');
      expect(ran).toEqual(expect.arrayContaining(['early', 'afterPeriods', 'boom', 'late']));
      // built-in periods + daily and the probe: all need beat_planning
      expect(r.stepsSkipped).toBeGreaterThanOrEqual(3);
      expect(r).not.toHaveProperty('dailyPlans');
      expect(r).not.toHaveProperty('periods');
    });

    it('run(): one organization per manual run; a held session lock skips it (one runner), failures counted', async () => {
      const o = await org('P8JC');
      target = o.t.tenantId;
      const ctx = { asOf: o.today, asOfFixed: true, trigger: 'MANUAL' as const, tenantId: o.t.tenantId };
      ran.length = 0;
      failing = true;
      const r = await job.run(ctx);
      expect(r).toMatchObject({ organizations: 1, attempted: 1, failed: 1, skipped: 0, stepsFailed: 1 });
      failing = false;
      const ok = await job.run(ctx);
      expect(ok).toMatchObject({ organizations: 1, attempted: 1, failed: 0, skipped: 0 });
      // another runner holds the organization's lock → this run skips it and changes nothing
      ran.length = 0;
      const prisma = h.app.get(PrismaService);
      const held = await prisma.withSessionLock(`planning.maintenance:${o.t.tenantId}`, () => job.run(ctx));
      expect(held.locked).toBe(true);
      if (held.locked) expect(held.value).toMatchObject({ organizations: 1, attempted: 1, skipped: 1, failed: 0 });
      expect(ran).toEqual([]);
      // a suspended organization is not attempted
      await h.owner.tenant.update({ where: { id: o.t.tenantId }, data: { status: 'SUSPENDED' } });
      expect(await job.run(ctx)).toMatchObject({ organizations: 0, attempted: 0 });
      await h.owner.tenant.update({ where: { id: o.t.tenantId }, data: { status: 'ACTIVE' } });
      target = '';
    });
  });

  // ───────────────────────────── plan change requests ─────────────────────────────

  describe('plan change requests', () => {
    it('validation and plan-state refusals: empty, unknown / past items, past days, stale version, draft, closed', async () => {
      const o = await org('P8CA', 2); // today = day 2, so day 1 is in the past
      const c = o.t.customerIds;
      const w = await approvedWeek(o, [
        [c[0]!, shift(o.today, -1)],
        [c[1]!, o.today],
        [c[2]!, shift(o.today, 1)],
      ]);
      const past = w.items.find((i) => i.customerId === c[0])!;
      const fut = w.items.find((i) => i.customerId === c[2])!;
      const cr = (body: object) =>
        send(`/admin/plans/${w.id}/change-requests`, { version: w.version, reason: 'r', ...body }, o.admin);
      const empty = await cr({}).expect(400);
      expect(empty.body.error.details[0]).toMatchObject({ path: 'add', code: 'EMPTY_CHANGE' });
      const bad = await cr({
        remove: [randomUUID(), past.id],
        update: [
          { id: randomUUID(), patch: { date: shift(o.today, 2) } },
          { id: past.id, patch: { date: shift(o.today, 2) } },
          { id: fut.id, patch: { date: shift(o.today, -1) } },
        ],
        add: [{ itemType: 'VISIT', customerId: c[3], date: shift(o.today, -1) }],
      }).expect(400);
      expect(bad.body.error.details.map((d: { path: string; code: string }) => `${d.path}:${d.code}`).sort()).toEqual(
        [
          'remove.0:NOT_FOUND',
          'remove.1:PAST_DAY',
          'update.0.id:NOT_FOUND',
          'update.1.id:PAST_DAY',
          'add.0.date:PAST_DAY',
          'update.2.patch.date:PAST_DAY',
        ].sort(),
      );
      // add items are checked like plan items (customer in reach, masters)
      const inv = await cr({
        add: [{ itemType: 'VISIT', customerId: c[3], date: shift(o.today, 1), purposeCode: 'NOPE' }],
      }).expect(400);
      expect(inv.body.error.details[0]).toMatchObject({ path: 'add.0.purposeCode', code: 'NOT_IN_LIST' });
      await send(
        `/admin/plans/${w.id}/change-requests`,
        { version: 99, reason: 'r', remove: [fut.id] },
        o.admin,
      ).expect(409);
      // a draft is edited directly
      const draft = (
        await send('/admin/plans', { kind: 'WEEK', date: shift(o.today, 7), ownerUserId: o.t.userId }, o.admin).expect(
          200,
        )
      ).body.data as Plan;
      const d = await send(
        `/admin/plans/${draft.id}/change-requests`,
        { version: draft.version, reason: 'r', remove: [randomUUID()] },
        o.admin,
      ).expect(409);
      expect(d.body.error.details.reason).toBe('PLAN_EDITABLE');
      // a completed plan can no longer change
      await h.owner.plan.update({ where: { id: w.id }, data: { status: 'COMPLETED' } });
      const closed = await cr({ remove: [fut.id] }).expect(409);
      expect(closed.body.error.details).toMatchObject({ reason: 'PLAN_CLOSED', lockedReason: 'COMPLETED' });
    });

    it('manual decision (no engine rule): pending blocks a second request; self-approval, reason, stale, decided refusals', async () => {
      const o = await org('P8CB');
      const c = o.t.customerIds;
      const w = await approvedWeek(o, [
        [c[0]!, shift(o.today, 1)],
        [c[1]!, shift(o.today, 2)],
      ]);
      const first = (
        await send(
          `/admin/plans/${w.id}/change-requests`,
          {
            version: w.version,
            reason: 'customer closed',
            remove: [w.items.find((i) => i.customerId === c[0])!.id],
            update: [{ id: w.items.find((i) => i.customerId === c[1])!.id, patch: { date: shift(o.today, 3) } }],
            add: [{ itemType: 'VISIT', customerId: c[2], date: shift(o.today, 4) }],
          },
          o.admin,
        ).expect(200)
      ).body.data as Cr;
      expect(first).toMatchObject({ status: 'PENDING', approvalRequestId: null });
      const dup = await send(
        `/admin/plans/${w.id}/change-requests`,
        { version: w.version, reason: 'again', remove: [w.items[0]!.id] },
        o.admin,
      ).expect(409);
      expect(dup.body.error.details).toMatchObject({ reason: 'CHANGE_PENDING', changeRequestId: first.id });
      // list: by plan and status; another tenant sees nothing and cannot decide it
      const list = (await get(`/admin/plan-change-requests?planId=${w.id}&status=PENDING`, o.admin).expect(200)).body;
      expect(list.data.map((r: Cr) => r.id)).toEqual([first.id]);
      const other = await seedTestTenant(h, 'P8CX');
      const ob = await webLogin(h, other.code, other.adminEmail, DEMO_PASSWORD);
      expect((await get(`/admin/plan-change-requests?planId=${w.id}`, ob).expect(200)).body.data).toEqual([]);
      await send(
        `/admin/plan-change-requests/${first.id}/decision`,
        { decision: 'APPROVE', version: first.version },
        ob,
      ).expect(404);
      // the requester cannot decide their own request; the plan owner cannot either (no permission on mobile path)
      const self = await send(
        `/admin/plan-change-requests/${first.id}/decision`,
        { decision: 'APPROVE', version: first.version },
        o.admin,
      ).expect(403);
      expect(self.body.error.details.reason).toBe('SELF_APPROVAL_FORBIDDEN');
      const noReason = await send(
        `/admin/plan-change-requests/${first.id}/decision`,
        { decision: 'REJECT', version: first.version },
        o.mgr,
      ).expect(400);
      expect(noReason.body.error.details[0]).toMatchObject({ path: 'comment', code: 'REQUIRED' });
      await send(`/admin/plan-change-requests/${first.id}/decision`, { decision: 'APPROVE', version: 9 }, o.mgr).expect(
        409,
      );
      // the manager cannot cancel someone else's request
      const nc = await send(`/admin/plan-change-requests/${first.id}/cancel`, { version: first.version }, o.mgr).expect(
        403,
      );
      expect(nc.body.error.details.reason).toBe('NOT_REQUESTER');
      const ok = (
        await send(
          `/admin/plan-change-requests/${first.id}/decision`,
          { decision: 'APPROVE', version: first.version, comment: 'fine' },
          o.mgr,
        ).expect(200)
      ).body.data as Cr;
      expect(ok.status).toBe('APPROVED');
      const p = await planNow(w.id, o.admin);
      expect(ok.appliedVersion).toBe(p.version);
      expect(
        p.items
          .filter((i) => i.state !== 'CANCELLED')
          .map((i) => `${i.customerId}@${i.date}`)
          .sort(),
      ).toEqual([`${c[1]}@${shift(o.today, 3)}`, `${c[2]}@${shift(o.today, 4)}`].sort());
      const again = await send(
        `/admin/plan-change-requests/${first.id}/decision`,
        { decision: 'REJECT', version: ok.version, comment: 'x' },
        o.mgr,
      ).expect(409);
      expect(again.body.error.details).toMatchObject({ reason: 'ALREADY_DECIDED', status: 'APPROVED' });
      await send(`/admin/plan-change-requests/${first.id}/cancel`, { version: ok.version }, o.admin).expect(409);
      // reject with a reason; then the requester cancels a fresh one (stale version refused first)
      const second = (
        await send(
          `/admin/plans/${w.id}/change-requests`,
          { version: p.version, reason: 'r2', add: [{ itemType: 'VISIT', customerId: c[3], date: shift(o.today, 5) }] },
          o.admin,
        ).expect(200)
      ).body.data as Cr;
      const rej = (
        await send(
          `/admin/plan-change-requests/${second.id}/decision`,
          { decision: 'REJECT', version: second.version, comment: 'not now' },
          o.mgr,
        ).expect(200)
      ).body.data as Cr;
      expect(rej.status).toBe('REJECTED');
      const third = (
        await send(
          `/admin/plans/${w.id}/change-requests`,
          { version: p.version, reason: 'r3', add: [{ itemType: 'VISIT', customerId: c[3], date: shift(o.today, 5) }] },
          o.admin,
        ).expect(200)
      ).body.data as Cr;
      await send(`/admin/plan-change-requests/${third.id}/cancel`, { version: 7 }, o.admin).expect(409);
      const cancelled = (
        await send(
          `/admin/plan-change-requests/${third.id}/cancel`,
          { version: third.version, comment: 'oops' },
          o.admin,
        ).expect(200)
      ).body.data as Cr;
      expect(cancelled.status).toBe('CANCELLED');
      const trail = (await planNow(w.id, o.admin)) as Plan & { versions?: { action: string }[] };
      expect(trail.versions?.map((v) => v.action)).toEqual(
        expect.arrayContaining(['CHANGE_REQUESTED', 'CHANGE_APPLIED', 'CHANGE_REJECTED', 'CHANGE_CANCELLED']),
      );
    });

    it('re-approval through the engine: inbox approve applies, inbox reject closes, requester cancel withdraws the request', async () => {
      const o = await org('P8CC');
      const c = o.t.customerIds;
      await ruleOn(o.t.tenantId, 'plan_change');
      const w = await approvedWeek(o, [
        [c[0]!, shift(o.today, 1)],
        [c[1]!, shift(o.today, 2)],
      ]);
      const mk = async (version: number, customer: string, day: number) =>
        (
          await send(
            `/admin/plans/${w.id}/change-requests`,
            { version, reason: 'more', add: [{ itemType: 'VISIT', customerId: customer, date: shift(o.today, day) }] },
            o.admin,
          ).expect(200)
        ).body.data as Cr;
      const act = (reqId: string, action: string) =>
        send(
          `/approvals/requests/${reqId}/actions`,
          { action, version: 1, operationId: randomUUID(), comment: 'c' },
          o.mgr,
        );
      const a = await mk(w.version, c[2]!, 3);
      expect(a.approvalRequestId).toBeTruthy();
      // decided only in the inbox
      const direct = await send(
        `/admin/plan-change-requests/${a.id}/decision`,
        { decision: 'APPROVE', version: a.version },
        o.mgr,
      ).expect(409);
      expect(direct.body.error.details.reason).toBe('APPROVAL_PENDING');
      await act(a.approvalRequestId!, 'APPROVE').expect(201);
      const aRow = await h.owner.planChangeRequest.findUniqueOrThrow({ where: { id: a.id } });
      expect(aRow.status).toBe('APPROVED');
      let p = await planNow(w.id, o.admin);
      expect(p.items.some((i) => i.customerId === c[2])).toBe(true);
      const b = await mk(p.version, c[3]!, 4);
      await act(b.approvalRequestId!, 'REJECT').expect(201);
      expect((await h.owner.planChangeRequest.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('REJECTED');
      p = await planNow(w.id, o.admin);
      expect(p.items.some((i) => i.customerId === c[3])).toBe(false);
      const d = await mk(p.version, c[4]!, 5);
      await send(`/admin/plan-change-requests/${d.id}/cancel`, { version: d.version }, o.admin).expect(200);
      const req = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: d.approvalRequestId! } });
      expect(req.status).toBe('CANCELLED');
      expect((await h.owner.planChangeRequest.findUniqueOrThrow({ where: { id: d.id } })).status).toBe('CANCELLED');
    });

    it('no re-approval → applied at once; same-day DAY plan rules (BLOCKED / ALLOWED)', async () => {
      const o = await org('P8CD');
      const c = o.t.customerIds;
      await policy(o.t.tenantId, { planning: { reapproveOnEdit: false } });
      const w = await approvedWeek(o, [[c[0]!, o.today]]);
      const auto = (
        await send(
          `/admin/plans/${w.id}/change-requests`,
          {
            version: w.version,
            reason: 'auto',
            add: [{ itemType: 'VISIT', customerId: c[1], date: shift(o.today, 1) }],
          },
          o.admin,
        ).expect(200)
      ).body.data as Cr;
      expect(auto.status).toBe('APPROVED');
      expect(auto.appliedVersion).toBe(w.version + 1);
      // today's daily plan (published) under the organization's same-day rule
      await policy(o.t.tenantId, {});
      await send('/admin/planning/daily/generate', { date: o.today }, o.admin).expect(200);
      await send('/admin/planning/daily/publish', { date: o.today }, o.admin).expect(200);
      const day = await h.owner.plan.findFirstOrThrow({
        where: { tenantId: o.t.tenantId, kind: 'DAY', ownerUserId: o.t.userId, deletedAt: null },
      });
      const setRule = async (rule: string) => {
        const st = (await get('/admin/org-settings', o.admin).expect(200)).body.data;
        await h
          .http()
          .patch(`${api}/admin/org-settings`)
          .set({ ...o.admin.headers, 'Idempotency-Key': randomUUID() })
          .send({ planning: { ...st.planning, sameDayChange: rule }, version: st.version, reason: 'rule' })
          .expect(200);
      };
      await setRule('BLOCKED');
      const blocked = await send(
        `/admin/plans/${day.id}/change-requests`,
        { version: day.version, reason: 'x', add: [{ itemType: 'VISIT', customerId: c[2], date: o.today }] },
        o.admin,
      ).expect(409);
      expect(blocked.body.error.details.reason).toBe('SAME_DAY_CHANGE_BLOCKED');
      await setRule('ALLOWED');
      const allowed = (
        await send(
          `/admin/plans/${day.id}/change-requests`,
          { version: day.version, reason: 'x', add: [{ itemType: 'VISIT', customerId: c[2], date: o.today }] },
          o.admin,
        ).expect(200)
      ).body.data as Cr;
      expect(allowed.status).toBe('APPROVED');
    });

    it('apply conflicts: the plan changed since the request → PLAN_CHANGED; commitments re-checked on apply', async () => {
      const o = await org('P8CE');
      const c = o.t.customerIds;
      const w = await approvedWeek(o, [
        [c[0]!, shift(o.today, 1)],
        [c[1]!, shift(o.today, 2)],
      ]);
      const x = w.items.find((i) => i.customerId === c[0])!;
      const cr = (
        await send(
          `/admin/plans/${w.id}/change-requests`,
          { version: w.version, reason: 'drop', remove: [x.id] },
          o.admin,
        ).expect(200)
      ).body.data as Cr;
      // meanwhile the item is gone (removed by another path)
      await h.owner.planItem.update({ where: { id: x.id }, data: { deletedAt: new Date() } });
      const conflict = await send(
        `/admin/plan-change-requests/${cr.id}/decision`,
        { decision: 'APPROVE', version: cr.version },
        o.mgr,
      ).expect(409);
      expect(conflict.body.error.details).toMatchObject({ reason: 'PLAN_CHANGED' });
      expect((await h.owner.planChangeRequest.findUniqueOrThrow({ where: { id: cr.id } })).status).toBe('PENDING');
      await send(`/admin/plan-change-requests/${cr.id}/cancel`, { version: cr.version }, o.admin).expect(200);

      // an approved monthly commitment of 2 visits for the team: adding a third visit to the approved week is refused
      await policy(o.t.tenantId, { beat: { approvalRequired: false }, planning: { reapproveOnEdit: false } });
      const m = (
        await send(
          '/admin/plans',
          {
            kind: 'MONTH',
            date: shift(o.today, 2), // the month of the two visits, also at the end of a month
            nodeId: o.t.nodeIds.ORG_REPORTING!.team,
            items: [{ itemType: 'COMMITMENT', metricCode: 'VISIT', value: 1 }],
          },
          o.admin,
        ).expect(200)
      ).body.data as Plan;
      await send(`/admin/plans/${m.id}/transitions`, { action: 'submit', version: m.version }, o.admin).expect(200);
      const p = await planNow(w.id, o.admin);
      const over = await send(
        `/admin/plans/${w.id}/change-requests`,
        { version: p.version, reason: 'more', add: [{ itemType: 'VISIT', customerId: c[2], date: shift(o.today, 2) }] },
        o.admin,
      ).expect(409);
      expect(over.body.error).toMatchObject({
        code: 'EXCEEDS_PARENT',
        details: { metricCode: 'VISIT', parentValue: 1 },
      });
      expect((await planNow(w.id, o.admin)).version).toBe(p.version); // nothing applied
    });

    it('mobile proposals: own plan only, out-of-scope managers cannot see or decide', async () => {
      const o = await org('P8CF');
      const c = o.t.customerIds;
      const w = await approvedWeek(o, [[c[0]!, shift(o.today, 1)]]);
      const field = await login(h, o.t.code);
      const mine = (
        await send(
          `/mobile/plans/${w.id}/change-requests`,
          { version: w.version, reason: 'shop shut', remove: [w.items[0]!.id] },
          field,
        ).expect(200)
      ).body.data as Cr;
      expect(mine.status).toBe('PENDING');
      // a manager of another branch: not in scope
      const branch = (
        await send(
          '/admin/hierarchy/nodes',
          {
            treeKey: 'ORG_REPORTING',
            parentId: o.t.nodeIds.ORG_REPORTING!.root,
            code: 'CF-BR',
            name: 'Branch',
            reason: 'x',
          },
          o.admin,
        ).expect(200)
      ).body.data.id as string;
      await send(
        '/admin/employees',
        {
          employeeCode: 'CF-OM',
          name: 'Other Manager',
          mobile: '9822700001',
          roleKeys: ['MANAGER'],
          placement: { nodeId: branch },
          reason: 'x',
        },
        o.admin,
      ).expect(200);
      const om = await webOtpLogin(h, o.t.code, '9822700001');
      expect((await get(`/admin/plan-change-requests?planId=${w.id}`, om).expect(200)).body.data).toEqual([]);
      await send(
        `/admin/plan-change-requests/${mine.id}/decision`,
        { decision: 'APPROVE', version: mine.version },
        om,
      ).expect(404);
      // the own manager decides it
      const ok = (
        await send(
          `/admin/plan-change-requests/${mine.id}/decision`,
          { decision: 'APPROVE', version: mine.version },
          o.mgr,
        ).expect(200)
      ).body.data as Cr;
      expect(ok.status).toBe('APPROVED');
    });
  });
});
