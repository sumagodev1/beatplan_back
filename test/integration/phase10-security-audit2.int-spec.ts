import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
import { PlansService } from '../../src/planning/plans.service.js';
import { PullChange } from '../../src/contracts/sync.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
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
 * Second Phase 10 security audit (docs/generated/PHASE10_SECURITY_AUDIT2.md): the §11.9 code (own daily plans, team
 * summary, customer photos, my submissions, phone comments). Every finding (SEC10-2 …) was an `it.fails`; all are fixed
 * on phase-10-back-gaps and run as plain tests (PHASE10_CONTRACT §11.9.7); the setup of every finding is asserted in a
 * normal test before it.
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const utc = (day: string) => new Date(`${day}T00:00:00Z`);
const cursorOf = (d: string | number, id: string) => Buffer.from(JSON.stringify([d, id])).toString('base64url');
type S = { headers: Record<string, string> };
type Plan = {
  id: string;
  status: string;
  version: number;
  ownPlan?: boolean;
  origin?: string | null;
  approvalRequestId: string | null;
  actions: { action: string }[];
  items: { id: string; customerId: string | null; date: string }[];
};

describeDb('Phase 10 security audit 2 — own daily plans, Home card, photos, submissions', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mate: Session;
  let fieldB: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let admin: WebSession;
  let mateId = '';
  let selfRoleId = '';
  let monday = '';
  /** Day `dow` (0 = Monday) of the n-th test week (three weeks out and later). */
  const day = (week: number, dow: number) => shift(monday, week * 7 + dow);

  const req = (method: 'get' | 'post' | 'put', path: string, s: S, body?: object, key: string = randomUUID()) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key });
    return body ? r.send(body) : r;
  };
  const makeOwn = async (s: S, date: string, customerId: string, submit = false): Promise<Plan> => {
    const r = await req('post', '/mobile/plans/day', s, { date, submit, items: [{ customerId }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Plan;
  };
  const step = (s: S, p: { id: string; version: number }, action: string) =>
    req('post', `/mobile/plans/${p.id}/transitions`, s, { action, version: p.version });
  const decide = async (s: S, requestId: string, action = 'APPROVE') => {
    const r = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
    return req('post', `/approvals/requests/${requestId}/actions`, s, {
      action,
      operationId: randomUUID(),
      version: r.version,
      ...(action === 'APPROVE' ? {} : { comment: 'audit' }),
    });
  };
  const planRow = (id: string) => h.owner.plan.findUniqueOrThrow({ where: { id } });
  const visitsOn = (userId: string, d: string) =>
    h.owner.visit.count({ where: { userId, plannedDate: utc(d), deletedAt: null } });
  const moduleOff = async (featureKey: string, fn: () => Promise<void>) => {
    const bump = () =>
      h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const o = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey, enabled: false },
    });
    await bump();
    try {
      await fn();
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: o.id } });
      await bump();
    }
  };
  const job = () => h.app.get(PlanningMaintenanceJob);
  /** Weekly plan of the field user made by the manager, submitted and approved (inbox when a rule routes it). */
  const approvedWeek = async (d: string, customerId: string) => {
    const w = await req('post', '/admin/plans', mgrWeb, {
      kind: 'WEEK',
      date: d,
      ownerUserId: A.userId,
      items: [{ customerId, date: d }],
    });
    expect(w.status, JSON.stringify(w.body)).toBe(200);
    const id = w.body.data.id as string;
    // the approval itself is covered by phase 8: the row is set to the approved state directly
    await h.owner.plan.update({ where: { id }, data: { status: 'APPROVED', approvedAt: new Date() } });
    return id;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10M');
    B = await seedTestTenant(h, 'P10N');
    const mkRole = (tenantId: string) =>
      h.owner.role.create({
        data: {
          tenantId,
          key: 'SELF_PLANNER_T',
          name: 'Self planner',
          permissionKeys: ['plan.own.create', 'form.submission.create'],
          status: 'ACTIVE',
          dataScope: 'OWN',
          calculatedChannel: 'MOBILE',
          confirmedChannel: 'MOBILE',
        },
      });
    const self = await mkRole(A.tenantId);
    const selfB = await mkRole(B.tenantId);
    selfRoleId = self.id;
    const fieldRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        employeeCode: `MATE-${randomUUID().slice(0, 6)}`,
        name: 'Team mate',
        mobile: '9876500078',
        status: 'ACTIVE',
        reportsToUserId: A.managerId,
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    mateId = u.id;
    await h.owner.userRole.createMany({
      data: [
        { tenantId: A.tenantId, userId: A.userId, roleId: self.id },
        { tenantId: A.tenantId, userId: A.managerId, roleId: self.id },
        { tenantId: A.tenantId, userId: mateId, roleId: self.id },
        { tenantId: A.tenantId, userId: mateId, roleId: fieldRole.id },
        { tenantId: B.tenantId, userId: B.userId, roleId: selfB.id },
      ],
    });
    field = await login(h, A.code);
    mate = await login(h, A.code, '9876500078');
    fieldB = await login(h, B.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    monday = shift(A.today, 21 - ((utc(A.today).getUTCDay() + 6) % 7));
  });
  afterAll(async () => h?.close());

  // ───────────── guard chain, tenant and owner isolation ─────────────

  describe('guard chain', () => {
    const routes = (): ['get' | 'post', string, object?][] => [
      ['post', '/mobile/plans/day', { date: day(0, 1), items: [{ customerId: A.customerIds[0] }] }],
      ['post', `/mobile/plans/${randomUUID()}/edit`, { version: 1, reason: 'x', remove: [randomUUID()] }],
      ['post', `/mobile/plans/${randomUUID()}/transitions`, { action: 'submit', version: 1 }],
      ['get', '/mobile/team/summary'],
      ['get', `/mobile/customers/${A.customerIds[0]}/photos`],
      ['get', '/mobile/forms/submissions'],
    ];

    it('no token → 401; web token on the phone routes → 403 (wrong channel)', async () => {
      for (const [m, p, b] of routes()) {
        const none = await h
          .http()
          [m](`${api}${p}`)
          .set({ 'X-App-Platform': 'android', 'X-App-Version': '1.0.0', 'X-App-Build': '1' })
          .send(b);
        expect(none.status, p).toBe(401);
        const web = await req(m, p, admin, b);
        expect(web.status, p).toBe(403);
      }
    });

    it('module off → 403 MODULE_NOT_ENABLED on its routes; the expiry step is skipped', async () => {
      await moduleOff('beat_planning', async () => {
        for (const [m, p, b] of routes().slice(0, 3)) {
          const r = await req(m, p, field, b);
          expect(r.status, p).toBe(403);
          expect(r.body.error.code, p).toBe('MODULE_NOT_ENABLED');
        }
        expect((await job().runTenant(A.tenantId, A.today)).ownPlansExpired).toBeUndefined();
      });
      await moduleOff('customers', async () => {
        await req('get', `/mobile/customers/${A.customerIds[0]}/photos`, field).expect(403);
      });
      await moduleOff('tasks', async () => {
        expect((await req('get', '/mobile/team/summary', mgrPhone).expect(200)).body.data.tasks).toBeNull();
      });
    });

    it('permission removed on a live session → 403; revoked device → refused; suspended organization → refused', async () => {
      const link = { tenantId_userId_roleId: { tenantId: A.tenantId, userId: mateId, roleId: selfRoleId } };
      const bump = () => h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
      await h.owner.userRole.delete({ where: link });
      await bump();
      await req('post', '/mobile/plans/day', mate, {
        date: day(0, 1),
        items: [{ customerId: A.customerIds[0] }],
      }).expect(403);
      await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: mateId, roleId: selfRoleId } });
      await bump();
      const lost = await login(h, A.code, '9876500078');
      await h.owner.device.updateMany({ where: { deviceKey: lost.deviceId }, data: { status: 'REVOKED' } });
      for (const [m, p, b] of routes()) expect([401, 403], p).toContain((await req(m, p, lost, b)).status);
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { status: 'SUSPENDED' } });
      try {
        for (const [m, p, b] of routes()) expect([401, 402, 403], p).toContain((await req(m, p, field, b)).status);
      } finally {
        await h.owner.tenant.update({ where: { id: A.tenantId }, data: { status: 'ACTIVE' } });
      }
    });
  });

  describe('ids from the client', () => {
    it('tenant / owner / creator / item user ids in the body → 400; another organization’s customer or beat → 400', async () => {
      const base = { date: day(0, 1), submit: false };
      const it0 = { customerId: A.customerIds[0] };
      for (const extra of [
        { ownerUserId: mateId },
        { tenantId: B.tenantId },
        { createdBy: mateId },
        { kind: 'WEEK' },
        { customData: { x: 1 } },
      ])
        await req('post', '/mobile/plans/day', field, { ...base, ...extra, items: [it0] }).expect(400);
      for (const extra of [
        { userId: mateId },
        { sourceItemId: randomUUID() },
        { visitId: A.visitIds[0] },
        { source: 'TASK' },
      ])
        await req('post', '/mobile/plans/day', field, { ...base, items: [{ ...it0, ...extra }] }).expect(400);
      await req('post', '/mobile/plans/day', field, { ...base, items: [{ customerId: B.customerIds[0] }] }).expect(400);
      expect(await h.owner.plan.count({ where: { ownerUserId: A.userId, kind: 'DAY', createdBy: A.userId } })).toBe(0);
    });

    it('a mate’s or another organization’s own plan is 404 for edit and every transition, and unchanged', async () => {
      const p = await makeOwn(mate, day(0, 1), await mateCustomer());
      for (const s of [field, fieldB, mgrPhone]) {
        await req('post', `/mobile/plans/${p.id}/edit`, s, {
          version: p.version,
          reason: 'steal',
          remove: [p.items[0]!.id],
        }).expect(404);
        for (const a of ['submit', 'withdraw', 'approve', 'publish', 'cancel'])
          expect((await step(s, p, a)).status, a).toBe(404);
      }
      expect(await planRow(p.id)).toMatchObject({ status: 'DRAFT', version: p.version });
    });

    it('only submit / withdraw run on plan.own.create: approve, reject, publish, cancel of my own plan → 403', async () => {
      const p = await makeOwn(field, day(0, 2), A.customerIds[0]!);
      // publish of an unapproved own plan is refused before any permission check (SEC10-2 M1: 409 APPROVAL_REQUIRED)
      const pub = await step(field, p, 'publish');
      expect(pub.status).toBe(409);
      expect(pub.body.error.details.reason).toBe('APPROVAL_REQUIRED');
      expect((await step(field, p, 'cancel')).status).toBe(403);
      const s = (await step(field, p, 'submit')).body.data as Plan;
      expect(s.status).toBe('SUBMITTED');
      for (const a of ['approve', 'reject', 'cancel']) expect((await step(field, s, a)).status, a).toBe(403);
      // the approval request itself: the owner is no approver
      expect([403, 404]).toContain((await decide(field, s.approvalRequestId!)).status);
      expect((await planRow(p.id)).status).toBe('SUBMITTED');
      expect(await visitsOn(A.userId, day(0, 2))).toBe(0);
    });
  });

  describe('own approval through delegation', () => {
    it('the manager cannot hand the request back to its owner; a standing delegation to the owner adds no approver', async () => {
      // the owner is even made eligible to decide (approval.request.act, ORG scope)
      const role = await h.owner.role.create({
        data: {
          tenantId: A.tenantId,
          key: 'APPROVER_T',
          name: 'Approver',
          permissionKeys: ['approval.request.act', 'approval.inbox.view'],
          status: 'ACTIVE',
          dataScope: 'ORG',
          calculatedChannel: 'BOTH',
          confirmedChannel: 'BOTH',
        },
      });
      await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.userId, roleId: role.id } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
      const dg = await req('post', '/approvals/delegations', admin, {
        fromUserId: A.managerId,
        toUserId: A.userId,
        startsOn: A.today,
        endsOn: shift(A.today, 60),
        reason: 'leave',
      });
      expect(dg.status, JSON.stringify(dg.body)).toBe(201);
      const p = await makeOwn(field, day(0, 3), A.customerIds[0]!, true);
      const rows = await h.owner.approvalStepApprover.findMany({ where: { requestId: p.approvalRequestId! } });
      expect(rows.map((r) => r.userId)).not.toContain(A.userId);
      expect((await decide(field, p.approvalRequestId!)).status).toBe(403);
      const r = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
      const d = await req('post', `/approvals/requests/${r.id}/actions`, mgrPhone, {
        action: 'DELEGATE',
        delegateToUserId: A.userId,
        comment: 'you decide',
        operationId: randomUUID(),
        version: r.version,
      });
      expect(d.status).toBe(400);
      expect((await planRow(p.id)).publishedAt).toBeNull();
      await h.owner.approvalDelegation.updateMany({ where: { toUserId: A.userId }, data: { revokedAt: new Date() } });
      await h.owner.userRole.deleteMany({ where: { roleId: role.id } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    });
  });

  // ───────────── races ─────────────

  describe('races', () => {
    it('two creates at once → one plan; two submits at once → one approval request', async () => {
      const d = day(1, 1);
      const body = { date: d, submit: false, items: [{ customerId: A.customerIds[0] }] };
      const rs = await Promise.all([1, 2, 3, 4].map(() => req('post', '/mobile/plans/day', field, body)));
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
      const p = rs.find((r) => r.status === 200)!.body.data as Plan;
      const ss = await Promise.all([1, 2, 3].map(() => step(field, p, 'submit')));
      expect(ss.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(await h.owner.approvalRequest.count({ where: { recordId: p.id } })).toBe(1);
    });

    it('approve against withdraw: never published with a cancelled request, never a 5xx', async () => {
      for (let i = 0; i < 6; i++) {
        const d = day(2 + Math.floor(i / 3), 1 + (i % 3));
        const p = await makeOwn(field, d, A.customerIds[0]!, true);
        const [a, w] = await Promise.all([decide(mgrPhone, p.approvalRequestId!), step(field, p, 'withdraw')]);
        expect(a.status, JSON.stringify(a.body)).toBeLessThan(500);
        expect(w.status, JSON.stringify(w.body)).toBeLessThan(500);
        const row = await planRow(p.id);
        const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
        expect([a.status, w.status].filter((x) => x < 300)).toHaveLength(1);
        if (a.status < 300) {
          expect(row.publishedAt).not.toBeNull();
          expect(rq.status).toBe('APPROVED');
          expect(await visitsOn(A.userId, d)).toBe(1);
        } else {
          expect(row).toMatchObject({ status: 'DRAFT', publishedAt: null, approvalRequestId: null });
          expect(rq.status).toBe('CANCELLED');
          expect(await visitsOn(A.userId, d)).toBe(0);
        }
      }
    });

    it('approve against the expiry job: request and plan stay consistent', async () => {
      for (let i = 0; i < 3; i++) {
        const d = day(4, 1 + i);
        const p = await makeOwn(field, d, A.customerIds[0]!, true);
        const [a, j] = await Promise.all([
          decide(mgrPhone, p.approvalRequestId!),
          job().runTenant(A.tenantId, shift(d, 1), '00:30'),
        ]);
        expect(a.status, JSON.stringify(a.body)).toBeLessThan(500);
        const row = await planRow(p.id);
        const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
        if (a.status < 300) {
          expect(rq.status).toBe('APPROVED');
          expect(row.status).not.toBe('CANCELLED');
        } else {
          expect(j.stepsFailed ?? 0).toBe(0);
          expect(rq.status).toBe('CANCELLED');
          expect(row.status).toBe('CANCELLED');
        }
      }
    });
  });

  // ───────────── expiry job and migration across organizations ─────────────

  describe('expiry and migration per organization', () => {
    it('the expiry of one organization never touches another one', async () => {
      const d = day(5, 1);
      const pb = await makeOwn(fieldB, d, B.customerIds[0]!, true);
      const pa = await makeOwn(field, d, A.customerIds[0]!, true);
      await job().runTenant(A.tenantId, shift(d, 1), '00:30');
      expect((await planRow(pa.id)).status).toBe('CANCELLED');
      expect((await planRow(pb.id)).status).toBe('SUBMITTED');
      expect((await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: pb.approvalRequestId! } })).status).toBe(
        'PENDING',
      );
    });

    it('migration plan_daily_own replayed: added only where missing, own rules and their versions untouched', async () => {
      const C = await seedTestTenant(h, 'P10O');
      const key = 'plan_daily_own';
      // B lost the rule (an older organization); C saved its own rule under the key, two versions, inactive
      await h.owner.approvalRuleVersion.deleteMany({ where: { tenantId: B.tenantId, ruleKey: key } });
      await h.owner.approvalRule.deleteMany({ where: { tenantId: B.tenantId, key } });
      const mine = { triggerActions: ['submit'], steps: [{ route: { type: 'LEVELS_UP', levels: 3 }, mode: 'ALL' }] };
      await h.owner.approvalRule.updateMany({
        where: { tenantId: C.tenantId, key },
        data: { status: 'INACTIVE', draft: mine },
      });
      await h.owner.approvalRuleVersion.updateMany({
        where: { tenantId: C.tenantId, ruleKey: key },
        data: { definition: mine },
      });
      const before = await h.owner.approvalRule.findMany({
        where: { tenantId: { not: B.tenantId } },
        orderBy: { id: 'asc' },
      });
      const versions = await h.owner.approvalRuleVersion.count();
      const sql = readFileSync('prisma/migrations/20270206400000_phase10_own_day_plan_rule/migration.sql', 'utf8');
      const stmts = sql
        .split('\n')
        .filter((l) => !l.startsWith('--'))
        .join('\n')
        .split(/;\s*\n/)
        .filter((s) => s.trim());
      await h.owner.$transaction(async (tx) => {
        for (const s of stmts) await tx.$executeRawUnsafe(s);
      });
      expect(
        await h.owner.approvalRule.findMany({ where: { tenantId: { not: B.tenantId } }, orderBy: { id: 'asc' } }),
      ).toEqual(before);
      expect(await h.owner.approvalRuleVersion.count()).toBe(versions + 1);
      expect(await h.owner.approvalRule.findMany({ where: { tenantId: B.tenantId, key } })).toHaveLength(1);
      const force = await h.owner.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_class WHERE relname IN ('approval_rules', 'approval_rule_versions', 'plans',
          'plan_items', 'task_history') AND relrowsecurity AND relforcerowsecurity`;
      expect(force[0]!.n).toBe(5);
    });
  });

  // ───────────── team summary, photos, submissions ─────────────

  describe('team summary counts', () => {
    it('people outside a block’s own scope are not counted in it', async () => {
      const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'MANAGER' } });
      const keys = role.permissionKeys;
      const bump = () => h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
      const full = (await req('get', '/mobile/team/summary', mgrPhone).expect(200)).body.data;
      expect(full.total).toBeGreaterThan(0);
      // visits / tasks only for myself (OWN), attendance not at all: the team must vanish from those blocks
      const own = await h.owner.role.create({
        data: {
          tenantId: A.tenantId,
          key: 'OWN_VISITS_T',
          name: 'Own visits',
          permissionKeys: ['visit.record.view', 'task.record.view'],
          status: 'ACTIVE',
          dataScope: 'OWN',
          calculatedChannel: 'BOTH',
          confirmedChannel: 'BOTH',
        },
      });
      await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.managerId, roleId: own.id } });
      await h.owner.role.update({
        where: { id: role.id },
        data: {
          permissionKeys: keys.filter((k) => !['visit.record.view', 'task.record.view', 'att.record.view'].includes(k)),
        },
      });
      await bump();
      await h.owner.visit.updateMany({
        where: { userId: A.userId, plannedDate: utc(A.today) },
        data: { source: 'PLANNED' },
      });
      try {
        const s = (await req('get', '/mobile/team/summary?depth=6', mgrPhone).expect(200)).body.data;
        expect(s.attendance).toBeNull();
        expect(s.visits).toEqual({ planned: 0, done: 0, plannedDone: 0, unplannedDone: 0, missed: 0, inProgress: 0 });
        expect(s.tasks).toEqual({ overdue: 0 });
        expect(Object.keys(s).sort()).toEqual([
          'attendance',
          'exceptions',
          'generatedAt',
          'tasks',
          'total',
          'tracking',
          'visits',
        ]);
      } finally {
        await h.owner.role.update({ where: { id: role.id }, data: { permissionKeys: keys } });
        await h.owner.userRole.deleteMany({ where: { roleId: own.id } });
        await bump();
      }
    });
  });

  describe('access after reassignment', () => {
    it('customer reassigned away: photos → 404 and my submission about it leaves my list', async () => {
      const cust = A.customerIds[1]!;
      await h.owner.fileMetadata.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          purpose: 'CUSTOMER_PHOTO',
          ownerUserId: A.userId,
          parentType: 'customer',
          parentId: cust,
          storageKey: `t/${A.tenantId}/2026/12/${randomUUID()}`,
          mime: 'image/jpeg',
          sizeBytes: 10n,
          fileName: 'a.jpg',
          status: 'READY',
          scanStatus: 'CLEAN',
        },
      });
      const sub = await h.owner.formSubmission.create({
        data: {
          tenantId: A.tenantId,
          formKey: 'survey',
          formVersion: 1,
          data: {},
          submittedBy: A.userId,
          operationId: randomUUID(),
          entityKey: 'customer',
          recordId: cust,
        },
      });
      const list = async () =>
        ((await req('get', '/mobile/forms/submissions', field).expect(200)).body.data.data as { id: string }[]).map(
          (x) => x.id,
        );
      expect((await req('get', `/mobile/customers/${cust}/photos`, field).expect(200)).body.data.items).toHaveLength(1);
      expect(await list()).toContain(sub.id);
      await h.owner.customer.update({ where: { id: cust }, data: { assignedUserId: mateId } });
      try {
        await req('get', `/mobile/customers/${cust}/photos`, field).expect(404);
        expect(await list()).not.toContain(sub.id);
      } finally {
        await h.owner.customer.update({ where: { id: cust }, data: { assignedUserId: A.userId } });
      }
    });

    it('a well-formed forged cursor returns only my own rows', async () => {
      const c = Buffer.from(JSON.stringify(['2099-01-01T00:00:00Z', randomUUID()])).toString('base64url');
      const r = (await req('get', `/mobile/forms/submissions?cursor=${c}`, mate).expect(200)).body.data;
      expect(r.data).toEqual([]);
    });
  });

  // ───────────── findings (were it.fails; fixed — §11.9.7) ─────────────

  describe('SEC10-2 H1: an own draft and a later weekly plan of the same day', () => {
    let d = '';
    let own: Plan;
    let weekCustomer = '';
    it('setup: the draft exists first, then the manager’s week with a visit that day is approved', async () => {
      d = day(6, 1);
      weekCustomer = A.customerIds[2]!;
      own = await makeOwn(field, d, A.customerIds[0]!);
      await approvedWeek(d, weekCustomer);
      const r = await job().runTenant(A.tenantId, d, '00:30');
      expect(r.stepsFailed ?? 0).toBe(0);
      expect(r.weeksStarted).toBe(1);
      await req('post', '/admin/planning/daily/publish', mgrWeb, { date: d, ownerUserIds: [A.userId] }).expect(200);
    });
    it('the visit of the approved week reaches the employee on that day', async () => {
      const v = await h.owner.visit.findMany({ where: { userId: A.userId, plannedDate: utc(d), deletedAt: null } });
      expect(v.map((x) => x.customerId)).toContain(weekCustomer);
    });
    it('the never submitted, never approved own draft is not what gets published instead', async () => {
      expect((await planRow(own.id)).publishedAt).toBeNull();
    });
    it('submitting an own draft is refused once a weekly plan covers the day (409 WEEK_PLAN_COVERS)', async () => {
      const d2 = day(7, 1);
      const p = await makeOwn(field, d2, A.customerIds[0]!);
      await approvedWeek(d2, weekCustomer);
      expect((await step(field, p, 'submit')).status).toBe(409);
    });
  });

  describe('SEC10-2 M1: a manager publishes their own daily plan without approval', () => {
    // SEC10-2 L6: an own plan holds only my customers — the manager plans a customer assigned to them
    it('phone: publish of my own unapproved draft is refused', async () => {
      const p = await makeOwn(mgrPhone, day(1, 2), await mgrCustomer());
      expect((await step(mgrPhone, p, 'publish')).status).toBeGreaterThanOrEqual(400);
    });
    it('web: the daily publish leaves my own unapproved draft alone', async () => {
      const d = day(1, 3);
      const p = await makeOwn(mgrPhone, d, await mgrCustomer());
      await req('post', '/admin/planning/daily/publish', mgrWeb, { date: d, ownerUserIds: [A.managerId] });
      expect((await planRow(p.id)).publishedAt).toBeNull();
    });
  });

  describe('SEC10-2 M2: visits of an own plan that were not done', () => {
    let d = '';
    it('setup: approved in the inbox, published, one visit, day over', async () => {
      d = day(8, 1);
      const p = await makeOwn(field, d, A.customerIds[0]!, true);
      expect((await decide(mgrPhone, p.approvalRequestId!)).status).toBe(201);
      expect(await visitsOn(A.userId, d)).toBe(1);
      expect((await job().runTenant(A.tenantId, shift(d, 1), '00:30')).stepsFailed ?? 0).toBe(0);
    });
    it('the undone visit becomes a PENDING exception for the manager', async () => {
      expect(await h.owner.exceptionEvent.count({ where: { userId: A.userId, date: utc(d) } })).toBe(1);
    });
  });

  describe('SEC10-2 M3: the seeded rule and an organization’s own daily-plan rule', () => {
    it('an organization’s own active DAY rule of equal priority still decides', async () => {
      const def = {
        triggerActions: ['submit'],
        condition: { '==': [{ var: 'kind' }, 'DAY'] },
        priority: 0,
        treeKey: 'ORG_REPORTING',
        steps: [{ route: { type: 'USERS', userIds: [B.adminId] }, mode: 'ANY' }],
        delegationAllowed: true,
        selfApproval: 'FORBIDDEN',
      };
      const id = randomUUID();
      const key = 'regional_day_rule';
      await h.owner.approvalRule.create({
        data: {
          id,
          tenantId: B.tenantId,
          key,
          labels: { en: 'Regional' },
          entityKey: 'plan',
          status: 'ACTIVE',
          publishedVersion: 1,
          draft: def,
          draftDirty: false,
        },
      });
      await h.owner.approvalRuleVersion.create({
        data: { tenantId: B.tenantId, ruleId: id, ruleKey: key, version: 1, definition: def, reason: 'own' },
      });
      const p = await makeOwn(fieldB, day(9, 2), B.customerIds[0]!, true);
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
      expect(rq.ruleKey).toBe(key);
    });
  });

  describe('SEC10-2 M4: rules checked at create are not checked again', () => {
    it('customer reassigned after the draft: submit is refused, no visit for a customer I lost', async () => {
      const cust = A.customerIds[2]!;
      const d = day(8, 4);
      const p = await makeOwn(field, d, cust);
      await h.owner.customer.update({ where: { id: cust }, data: { assignedUserId: mateId } });
      try {
        await req('get', `/mobile/customers/${cust}/photos`, field).expect(404);
        const s = await step(field, p, 'submit');
        if (s.status === 200) await decide(mgrPhone, s.body.data.approvalRequestId);
        expect(await visitsOn(A.userId, d)).toBe(0);
        expect(s.status).toBe(400);
        expect(s.body.error.details).toEqual([{ path: `items.${p.items[0]!.id}.customerId`, code: 'NOT_FOUND' }]);
      } finally {
        await h.owner.customer.update({ where: { id: cust }, data: { assignedUserId: A.userId } });
      }
    });
    it('the day became a holiday after the draft: submit is refused (NON_WORKING_DAY)', async () => {
      const d = day(8, 3);
      const p = await makeOwn(field, d, A.customerIds[0]!);
      const cal = await h.owner.calendar.findFirstOrThrow({ where: { tenantId: A.tenantId, isDefault: true } });
      const hol = await h.owner.holiday.create({
        data: { tenantId: A.tenantId, calendarId: cal.id, date: utc(d), name: 'Audit day', typeCode: 'NATIONAL' },
      });
      try {
        // the rule itself works for a new plan
        const fresh = await req('post', '/mobile/plans/day', mate, {
          date: d,
          items: [{ customerId: await mateCustomer() }],
        });
        expect(fresh.status).toBe(400);
        const s = await step(field, p, 'submit');
        expect(s.status).toBe(400);
        expect(s.body.error.details[0]).toMatchObject({ path: 'date', code: 'NON_WORKING_DAY' });
      } finally {
        await h.owner.holiday.delete({ where: { id: hol.id } });
      }
    });
  });

  describe('SEC10-2 M5: one plan that cannot be cancelled stops the expiry of its organization', () => {
    it('other own plans are still expired and the step does not fail', async () => {
      const wf = await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId: B.tenantId, key: 'plan', isPublished: true },
      });
      // the organization allows cancelling only plans that were never submitted (guard = organization data)
      const def = wf.definition as { states: object[]; transitions: { action: string; guard?: unknown }[] };
      const version = wf.version + 1;
      await h.owner.workflowDefinition.update({ where: { id: wf.id }, data: { isPublished: false } });
      await h.owner.workflowDefinition.create({
        data: {
          ...wf,
          id: randomUUID(),
          version,
          isPublished: true,
          definition: {
            ...def,
            transitions: def.transitions.map((t) =>
              t.action === 'cancel' ? { ...t, guard: { '!': [{ var: 'submitted' }] } } : t,
            ),
          },
        } as never,
      });
      const stuck = await makeOwn(fieldB, day(9, 3), B.customerIds[0]!, true);
      // week 10 is beyond the horizon of 90 days on a Monday or Tuesday
      const draft = await makeOwn(fieldB, day(9, 4), B.customerIds[0]!);
      expect((await planRow(stuck.id)).workflowVersion).toBe(version);
      await job().runTenant(B.tenantId, day(10, 2), '00:30');
      expect((await planRow(draft.id)).status).toBe('CANCELLED');
    });
  });

  describe('SEC10-2 low findings', () => {
    it('L1 edit: another organization’s customer in an update patch → 400, not 500', async () => {
      const p = await makeOwn(field, day(9, 1), A.customerIds[0]!);
      const r = await req('post', `/mobile/plans/${p.id}/edit`, field, {
        version: p.version,
        reason: 'x',
        update: [{ id: p.items[0]!.id, patch: { customerId: B.customerIds[0] } }],
      });
      expect(r.status).toBe(400);
    });
    it('L1 create: an unknown beat id → 400, not 500', async () => {
      const r = await req('post', '/mobile/plans/day', field, {
        date: day(9, 2),
        submit: false,
        items: [{ customerId: A.customerIds[0], beatId: randomUUID() }],
      });
      expect(r.status).toBe(400);
    });
    for (const [what, q] of [
      ['cursor with a broken id', `cursor=${cursorOf('2026-01-01T00:00:00Z', '-'.repeat(36))}`],
      ['cursor with a date PostgreSQL cannot hold', `cursor=${cursorOf(-8.64e15, randomUUID())}`],
      ['formKey with a NUL character', 'formKey=a%00b'],
    ] as const)
      it(`L2 my submissions: ${what} → 400, not 500`, async () => {
        expect((await req('get', `/mobile/forms/submissions?${q}`, field)).status).toBe(400);
      });
    it('L3 a past date answers 400 date PAST_PERIOD, not "locked today"', async () => {
      const r = await req('post', '/mobile/plans/day', field, {
        date: shift(A.today, -1),
        items: [{ customerId: A.customerIds[0] }],
      });
      expect(r.status).toBe(400);
    });
    it('L4 the expiry records the system (null) as actor of the cancelled request, not a made-up user id', async () => {
      const d = day(5, 4);
      const p = await makeOwn(field, d, A.customerIds[0]!, true);
      await job().runTenant(A.tenantId, shift(d, 1), '00:30');
      const a = await h.owner.approvalAction.findFirst({
        where: { requestId: p.approvalRequestId!, action: 'CANCEL' },
      });
      expect(a?.actorUserId ?? null).toBeNull();
    });
    it('L5 a daily plan generated from my approved week is not an "own plan" I can edit on the phone', async () => {
      const d = day(9, 1);
      const w = await req('post', '/admin/plans', mgrWeb, {
        kind: 'WEEK',
        date: d,
        ownerUserId: A.managerId,
        items: [{ customerId: A.customerIds[0], date: d }],
      }).expect(200);
      await h.owner.plan.update({
        where: { id: w.body.data.id },
        data: { status: 'APPROVED', approvedAt: new Date() },
      });
      await req('post', '/admin/planning/daily/generate', mgrWeb, { date: d, ownerUserIds: [A.managerId] }).expect(200);
      const mine = (await req('get', `/mobile/plans?date=${d}`, mgrPhone).expect(200)).body.data.day as Plan;
      const e = await req('post', `/mobile/plans/${mine.id}/edit`, mgrPhone, {
        version: mine.version,
        reason: 'x',
        remove: [mine.items[0]!.id],
      });
      expect(e.status).toBe(404);
    });
    it('L6 on the phone I plan only customers that are mine, not a team member’s', async () => {
      const r = await req('post', '/mobile/plans/day', mgrPhone, {
        date: day(5, 2),
        submit: false,
        items: [{ customerId: A.customerIds[0] }],
      });
      expect(r.status).toBe(400);
    });
  });

  // ───────────── the fixes, beyond the audit's cases (§11.9.7) ─────────────

  /** A weekly plan of the field user approved by the system through the workflow (state listeners run). */
  const approveWeekBySystem = async (d: string) => {
    const w = await req('post', '/admin/plans', mgrWeb, {
      kind: 'WEEK',
      date: d,
      ownerUserId: A.userId,
      items: [{ customerId: A.customerIds[2], date: d }],
    });
    expect(w.status, JSON.stringify(w.body)).toBe(200);
    const id = w.body.data.id as string;
    await h.owner.plan.update({ where: { id }, data: { status: 'SUBMITTED', submittedAt: new Date() } });
    const plans = h.app.get(PlansService);
    await h.app.get(PrismaService).withTenant(A.tenantId, async (tx) => {
      const c = await plans.systemCtx(tx, A.tenantId, null);
      const [p] = await plans.withPeriods(tx, [id]);
      await plans.transitionIn(tx, c, null, p!, 'approve', null);
    });
    return id;
  };
  const trailHas = async (planId: string, action: string, reason: string) =>
    (await h.owner.planVersion.findMany({ where: { planId, action } })).some((v) => v.reason === reason);
  const outboxOf = (aggregateId: string, eventType: string) =>
    h.owner.outboxEvent.findMany({ where: { aggregateId, eventType } });

  // days: week 5 Mon / Wed / Thu are free of the field user's live plans here (the races above use weeks 1–4 at random)
  describe('SEC10-2 fixes: an approved week wins, never losing what is in force (H1)', () => {
    it('week approved → own draft and own waiting plan of its days cancelled (WEEK_PLAN_COVERS); published one kept', async () => {
      const draft = await makeOwn(field, day(5, 0), A.customerIds[0]!);
      const waiting = await makeOwn(field, day(5, 2), A.customerIds[0]!, true);
      const live = await makeOwn(field, day(5, 3), A.customerIds[0]!, true);
      expect((await decide(mgrPhone, live.approvalRequestId!)).status).toBe(201);
      expect((await planRow(live.id)).publishedAt).not.toBeNull();
      expect(await visitsOn(A.userId, day(5, 3))).toBe(1);

      const week = await approveWeekBySystem(day(5, 0));

      for (const p of [draft, waiting]) {
        const row = await planRow(p.id);
        expect(row.status).toBe('CANCELLED');
        expect(row.updatedBy).toBeNull();
        expect(await trailHas(p.id, 'CANCEL', 'WEEK_PLAN_COVERS')).toBe(true);
      }
      // the waiting request: cancelled with the reason (approver's inbox), requester told, audited
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: waiting.approvalRequestId! } });
      expect(rq.status).toBe('CANCELLED');
      const act = await h.owner.approvalAction.findFirstOrThrow({ where: { requestId: rq.id, action: 'CANCEL' } });
      expect(act).toMatchObject({ comment: 'WEEK_PLAN_COVERS', actorUserId: null });
      expect(await outboxOf(rq.id, 'approval.decided')).toHaveLength(1);
      expect(
        await h.owner.auditLog.count({ where: { entityId: rq.id, action: 'approval.cancelled', actorUserId: null } }),
      ).toBe(1);
      // the draft had no request: its owner hears plan.cancelled with the reason
      const n = await outboxOf(draft.id, 'notification.requested');
      expect(n.map((e) => (e.payload as { templateKey: string }).templateKey)).toContain('plan.cancelled');
      expect(
        n.find((e) => (e.payload as { templateKey: string }).templateKey === 'plan.cancelled')!.payload,
      ).toMatchObject({
        recipients: [A.userId],
        data: { planId: draft.id, date: day(5, 0), reason: 'WEEK_PLAN_COVERS' },
      });
      // published + visits untouched
      expect((await planRow(live.id)).status).toBe('IN_PROGRESS');
      expect(await visitsOn(A.userId, day(5, 3))).toBe(1);
      // the phone learns why the plans left its pull: tombstone + cancellation (code, day, the covering week)
      const changes: PullChange[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 30; i++) {
        const pr = (
          await h
            .http()
            .get(`${api}/mobile/sync/pull`)
            .query({ dataset: 'plans', ...(cursor ? { cursor } : {}) })
            .set(field.headers)
            .expect(200)
        ).body.data as { changes: PullChange[]; nextCursor: string; hasMore: boolean };
        changes.push(...pr.changes);
        cursor = pr.nextCursor;
        if (!pr.hasMore) break;
      }
      for (const c of changes) expect(PullChange.safeParse(c).success).toBe(true);
      const tomb = changes.filter((c) => c.id === draft.id).at(-1)!;
      expect(tomb).toMatchObject({
        deleted: true,
        cancellation: {
          status: 'CANCELLED',
          reason: 'WEEK_PLAN_COVERS',
          kind: 'DAY',
          date: day(5, 0),
          weekPlanId: week,
        },
      });
      expect(tomb.record).toBeUndefined();
      expect(changes.filter((c) => c.id === waiting.id).at(-1)!.cancellation?.reason).toBe('WEEK_PLAN_COVERS');
      // a phase-09 phone reads the same answer: the change has exactly its old keys plus one optional extra
      expect(Object.keys(tomb).sort()).toEqual(['cancellation', 'deleted', 'entity', 'id', 'version']);
    });

    it('a new own plan for a day of the approved week → 409 WEEK_PLAN_COVERS', async () => {
      const r = await req('post', '/mobile/plans/day', field, {
        date: day(5, 0),
        items: [{ customerId: A.customerIds[0] }],
      });
      expect(r.status).toBe(409);
      expect(r.body.error.details.reason).toBe('WEEK_PLAN_COVERS');
    });
  });

  describe('SEC10-2 fixes: rules checked again when the approved plan goes into force (M4)', () => {
    const lose = (id: string) => h.owner.customer.update({ where: { id }, data: { assignedUserId: mateId } });
    const back = (id: string) => h.owner.customer.update({ where: { id }, data: { assignedUserId: A.userId } });
    it('the only customer lost while waiting → approved, then cancelled NO_VALID_ITEMS, no visit', async () => {
      const cust = A.customerIds[1]!;
      const p = await makeOwn(field, day(1, 2), cust, true);
      await lose(cust);
      try {
        expect((await decide(mgrPhone, p.approvalRequestId!)).status).toBe(201);
      } finally {
        await back(cust);
      }
      const row = await planRow(p.id);
      expect(row.status).toBe('CANCELLED');
      expect(row.approvedAt).not.toBeNull();
      expect(await trailHas(p.id, 'CANCEL', 'NO_VALID_ITEMS')).toBe(true);
      expect(await visitsOn(A.userId, day(1, 2))).toBe(0);
      const n = await outboxOf(p.id, 'notification.requested');
      expect(n.some((e) => (e.payload as { templateKey: string }).templateKey === 'plan.cancelled')).toBe(true);
    });
    it('one of two customers lost → published without it (item CANCELLED, publish comment ITEMS_LEFT_OUT)', async () => {
      const [keep, gone] = [A.customerIds[0]!, A.customerIds[1]!];
      const r = await req('post', '/mobile/plans/day', field, {
        date: day(1, 3),
        submit: true,
        items: [{ customerId: keep }, { customerId: gone }],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const p = r.body.data as Plan;
      await lose(gone);
      try {
        expect((await decide(mgrPhone, p.approvalRequestId!)).status).toBe(201);
      } finally {
        await back(gone);
      }
      expect((await planRow(p.id)).status).toBe('IN_PROGRESS');
      expect(await trailHas(p.id, 'PUBLISH', 'ITEMS_LEFT_OUT')).toBe(true);
      const items = await h.owner.planItem.findMany({ where: { planId: p.id } });
      expect(items.find((i) => i.customerId === gone)!.state).toBe('CANCELLED');
      const v = await h.owner.visit.findMany({
        where: { userId: A.userId, plannedDate: utc(day(1, 3)), deletedAt: null },
      });
      expect(v.map((x) => x.customerId)).toEqual([keep]);
    });
  });

  describe('SEC10-2 fixes: approval floor, rule, lock order, index', () => {
    it('M1: actions of my own unapproved draft never offer publish / start', async () => {
      const p = await makeOwn(mgrPhone, day(3, 3), await mgrCustomer());
      const d = (await req('get', `/mobile/plans?date=${day(3, 3)}`, mgrPhone).expect(200)).body.data.day as Plan;
      expect(d.id).toBe(p.id);
      expect(d.actions.map((a) => a.action)).not.toContain('publish');
      expect(d.actions.map((a) => a.action)).not.toContain('start');
      const w = (await req('get', `/admin/plans/${p.id}`, mgrWeb).expect(200)).body.data as Plan;
      expect(w.actions.map((a) => a.action)).not.toContain('publish');
    });
    it('M3: a new organization gets plan_daily_own at the floor priority (-1000)', async () => {
      const v = await h.owner.approvalRuleVersion.findFirstOrThrow({
        where: { tenantId: A.tenantId, ruleKey: 'plan_daily_own' },
      });
      expect((v.definition as { priority: number }).priority).toBe(-1000);
    });
    it('L7: approve and withdraw of the same plan at once — one wins, no deadlock, no 500', async () => {
      const p = await makeOwn(field, day(1, 4), A.customerIds[0]!, true);
      const [a, w] = await Promise.all([decide(mgrPhone, p.approvalRequestId!), step(field, p, 'withdraw')]);
      expect([a.status, w.status].filter((x) => x >= 500)).toEqual([]);
      const row = await planRow(p.id);
      expect(['IN_PROGRESS', 'DRAFT']).toContain(row.status);
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
      expect(rq.status).toBe(row.status === 'DRAFT' ? 'CANCELLED' : 'APPROVED');
    });
    it('L8: my submissions read by an index on (tenant, submitter, created_at, id)', async () => {
      const r = await h.owner.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_indexes
         WHERE indexname = 'form_submissions_tenant_id_submitted_by_created_at_id_idx'`;
      expect(r[0]!.n).toBe(1);
    });
  });

  describe('canDecide on plan rows and details (§11.9.7)', () => {
    const rowOf = async (s: S, id: string) =>
      (
        (await req('get', `/admin/plans?ownerUserId=${A.userId}&kind=DAY&pageSize=100`, s).expect(200)).body
          .data as (Plan & {
          canDecide?: boolean;
        })[]
      ).find((r) => r.id === id);
    const detailOf = async (s: S, id: string) =>
      (await req('get', `/admin/plans/${id}`, s).expect(200)).body.data as Plan & { canDecide?: boolean };
    it('waiting request: the approver yes; a non-approver admin, the owner no; after delegation the delegate yes', async () => {
      const p = await makeOwn(field, day(3, 0), A.customerIds[0]!, true);
      expect((await rowOf(mgrWeb, p.id))?.canDecide).toBe(true);
      expect((await detailOf(mgrWeb, p.id)).canDecide).toBe(true);
      // origin is the same for every caller; ownPlan stays "mine"
      expect(await rowOf(mgrWeb, p.id)).toMatchObject({ origin: 'OWN', ownPlan: false });
      expect((await detailOf(admin, p.id)).origin).toBe('OWN');
      expect((await rowOf(admin, p.id))?.canDecide).toBe(false);
      expect((await detailOf(admin, p.id)).canDecide).toBe(false);
      const mine = (await req('get', `/mobile/plans?date=${day(3, 0)}`, field).expect(200)).body.data.day as Plan & {
        canDecide?: boolean;
      };
      expect(mine.canDecide).toBe(false);
      // the flag agrees with the engine: the admin is refused, then the delegate decides
      expect((await decide(admin, p.approvalRequestId!)).status).toBe(403);
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.approvalRequestId! } });
      const dg = await req('post', `/approvals/requests/${rq.id}/actions`, mgrPhone, {
        action: 'DELEGATE',
        operationId: randomUUID(),
        version: rq.version,
        delegateToUserId: A.adminId,
        comment: 'away',
      });
      expect(dg.status, JSON.stringify(dg.body)).toBe(201);
      expect((await rowOf(admin, p.id))?.canDecide).toBe(true);
      expect((await decide(admin, p.approvalRequestId!)).status).toBe(201);
      expect((await detailOf(admin, p.id)).canDecide).toBe(false);
    });
    it('no request: the approve permission holder in scope yes, the owner / submitter no', async () => {
      const w = await req('post', '/admin/plans', mgrWeb, {
        kind: 'DAY',
        date: day(3, 4),
        ownerUserId: A.userId,
        items: [{ customerId: A.customerIds[0], date: day(3, 4) }],
      });
      expect(w.status, JSON.stringify(w.body)).toBe(200);
      const id = w.body.data.id as string;
      await h.owner.plan.update({
        where: { id },
        data: { status: 'SUBMITTED', submittedAt: new Date(), submittedBy: A.userId },
      });
      expect((await rowOf(mgrWeb, id))?.canDecide).toBe(true);
      expect((await rowOf(mgrWeb, id))?.origin).toBeNull();
      expect((await detailOf(admin, id)).canDecide).toBe(true);
      const mine = (await req('get', `/mobile/plans?date=${day(3, 4)}`, field).expect(200)).body.data.day as Plan & {
        canDecide?: boolean;
      };
      expect(mine.canDecide).toBe(false);
    });
  });

  /** A customer assigned to the manager (a copy of a seeded one, created once). */
  let mgrCust = '';
  async function mgrCustomer(): Promise<string> {
    if (!mgrCust) {
      const src = await h.owner.customer.findUniqueOrThrow({ where: { id: A.customerIds[0]! } });
      const id = randomUUID();
      await h.owner.customer.create({
        data: { ...src, id, code: `MGR-${id.slice(0, 6)}`, assignedUserId: A.managerId } as never,
      });
      mgrCust = id;
    }
    return mgrCust;
  }

  /** A customer assigned to the team mate (created once). */
  let mateCust = '';
  async function mateCustomer(): Promise<string> {
    if (!mateCust) {
      mateCust = A.customerIds[3] ?? A.customerIds[A.customerIds.length - 1]!;
      await h.owner.customer.update({ where: { id: mateCust }, data: { assignedUserId: mateId } });
    }
    return mateCust;
  }
});
