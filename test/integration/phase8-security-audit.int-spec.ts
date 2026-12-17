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
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

/**
 * Phase 8 security audit (docs/generated/PHASE8_SECURITY_AUDIT.md). Attacks the Phase 8 attack suite does not reach:
 * approval bypasses (publish from DRAFT, owner self-approval, target value after approval, carry-forward approval via
 * RESCHEDULE), EXCEEDS_PARENT under concurrency, out-of-scope customers through recurrences, view-only issue writers,
 * real cross-tenant ids in copy / change-request decisions / mixed bulk actions, suspended organization and revoked
 * device on the new mobile routes.
 *
 * Tests named `SEC8-…` that document an OPEN finding use `it.fails`: they assert the SECURE behaviour, so they pass
 * while the hole exists only because vitest inverts them. When the fix lands the test "fails" — switch it to `it`.
 * SEC8-M2 (a race) is `it.skip` for the same reason in the other direction; the sequential control test runs.
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describeDb(
  'Phase 8 security audit — approval bypasses, concurrency, scope, view-only writers, lifecycle guards',
  () => {
    let h: Harness;
    let A: Awaited<ReturnType<typeof seedTestTenant>>;
    let B: Awaited<ReturnType<typeof seedTestTenant>>;
    let admin: WebSession;
    let mgr: WebSession;
    let adminB: WebSession;
    let field: Session;
    let nextWeekDay = '';
    let otherMgrId = '';
    let e2Id = '';

    const send = (
      m: 'post' | 'patch' | 'put',
      path: string,
      body: object,
      s: { headers: Record<string, string> } = admin,
    ) =>
      h
        .http()
        [m](`${api}${path}`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const ok = <T extends { status: number; body: { error?: unknown } }>(r: T): T => {
      expect(r.status, JSON.stringify(r.body.error)).toBeLessThan(300);
      return r;
    };
    const get = (path: string, s: { headers: Record<string, string> } = admin) =>
      h.http().get(`${api}${path}`).set(s.headers);
    const rulesOff = () =>
      h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    const weekPlan = async (owner: string, customer: string, s: WebSession = admin, day = nextWeekDay) =>
      (
        await send(
          'post',
          '/admin/plans',
          {
            kind: 'WEEK',
            date: day,
            ownerUserId: owner,
            items: [{ itemType: 'VISIT', customerId: customer, date: day }],
          },
          s,
        ).then((r) => {
          expect(r.status, JSON.stringify(r.body.error)).toBe(200);
          return r;
        })
      ).body.data as { id: string; version: number; status: string; periodId: string; items: { id: string }[] };

    beforeAll(async () => {
      h = await createHarness();
      A = await seedTestTenant(h, 'P8S', { customers: 12 });
      B = await seedTestTenant(h, 'P8T');
      admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
      adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
      mgr = await webLogin(h, A.code, '9876543211');
      field = await login(h, A.code);
      const dow = new Date(`${A.today}T00:00:00Z`).getUTCDay() || 7;
      nextWeekDay = shift(A.today, 8 - dow);
      // a second branch with its own manager (out of mgr's scope)
      const branch = (
        await send('post', '/admin/hierarchy/nodes', {
          treeKey: 'ORG_REPORTING',
          parentId: A.nodeIds.ORG_REPORTING!.root,
          code: 'SEC-BR2',
          name: 'Other branch',
          reason: 'security audit',
        }).expect(200)
      ).body.data.id as string;
      otherMgrId = (
        await send('post', '/admin/employees', {
          employeeCode: 'SEC-OM',
          name: 'Other Manager',
          mobile: '9822600001',
          roleKeys: ['MANAGER'],
          placement: { nodeId: branch },
          reason: 'security audit',
        }).expect(200)
      ).body.data.id as string;
      // a second field employee in mgr's team
      e2Id = (
        await send('post', '/admin/employees', {
          employeeCode: 'SEC-E2',
          name: 'Second Field',
          mobile: '9822600002',
          roleKeys: ['FIELD_EMPLOYEE'],
          placement: { nodeId: A.nodeIds.ORG_REPORTING!.team },
          reason: 'security audit',
        }).expect(200)
      ).body.data.id as string;
    });
    afterAll(async () => h.close());

    it.fails(
      'SEC8-H1 (fixed = 409): a WEEK plan cannot skip submit / approval through the DRAFT → publish transition',
      async () => {
        // the default weekly approval rule is ACTIVE here: a weekly plan must go through the manager's approval
        const p = await weekPlan(A.userId, A.customerIds[0]!, mgr);
        expect(p.status).toBe('DRAFT');
        const r = await send(
          'post',
          `/admin/plans/${p.id}/transitions`,
          { action: 'publish', version: p.version },
          mgr,
        );
        // record the observed behaviour for the report
        const row = await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } });
        expect({
          status: r.status,
          planStatus: row.status,
          submittedAt: row.submittedAt,
          approvedAt: row.approvedAt,
        }).toMatchObject({ status: 409 });
      },
    );

    it.fails(
      'SEC8-H1b: the same bypass on a MONTH node plan turns commitments "approved" with no approval',
      async () => {
        const m = (
          await send('post', '/admin/plans', {
            kind: 'MONTH',
            date: shift(nextWeekDay, 35),
            nodeId: A.nodeIds.ORG_REPORTING!.team,
            items: [{ itemType: 'COMMITMENT', metricCode: 'VISIT', value: 5 }],
          }).expect(200)
        ).body.data;
        const r = await send('post', `/admin/plans/${m.id}/transitions`, { action: 'publish', version: m.version });
        expect(r.status).toBe(409);
      },
    );

    it.fails(
      'SEC8-M1 (fixed = 403): the plan OWNER cannot approve their own plan submitted by someone else',
      async () => {
        await rulesOff();
        const p = await weekPlan(A.managerId, A.customerIds[4]!, admin);
        const s = (
          await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }).expect(200)
        ).body.data;
        expect(s.status).toBe('SUBMITTED');
        // the owner (manager) approves the plan about their own week
        const r = await send(
          'post',
          `/admin/plans/${p.id}/transitions`,
          { action: 'approve', version: s.version },
          mgr,
        );
        expect(r.status).toBe(403);
      },
    );

    // Race: observed 2 × 200 on 2026-12-17 (both submits pass). Skipped because a race test can flip either way;
    // un-skip after the fix (lock the monthly commitment rows) — it must then always pass.
    it.skip('SEC8-M2 (fixed = one 409): concurrent weekly submits cannot exceed the approved monthly commitment', async () => {
      await rulesOff();
      const day = shift(nextWeekDay, 7);
      const m = (
        await send('post', '/admin/plans', {
          kind: 'MONTH',
          date: day,
          nodeId: A.nodeIds.ORG_REPORTING!.team,
          items: [{ itemType: 'COMMITMENT', metricCode: 'VISIT', value: 1 }],
        }).expect(200)
      ).body.data;
      const sub = (
        await send('post', `/admin/plans/${m.id}/transitions`, { action: 'submit', version: m.version }).expect(200)
      ).body.data;
      const ap = await send(
        'post',
        `/admin/plans/${m.id}/transitions`,
        { action: 'approve', version: sub.version },
        mgr,
      );
      expect(ap.status, JSON.stringify(ap.body.error)).toBe(200);
      const w1 = await weekPlan(A.userId, A.customerIds[5]!, admin, day);
      const w2 = await weekPlan(e2Id, A.customerIds[6]!, admin, day);
      const res = await Promise.all(
        [w1, w2].map((w) => send('post', `/admin/plans/${w.id}/transitions`, { action: 'submit', version: w.version })),
      );
      const codes = res.map((r) => `${r.status}:${r.body.error?.code ?? ''}`);
      expect(codes.filter((c) => c.startsWith('200')).length, codes.join(' ')).toBeLessThanOrEqual(1);
    });

    it('EXCEEDS_PARENT sequential control: the second weekly submit over the monthly commitment is refused', async () => {
      await rulesOff();
      const day = shift(nextWeekDay, 42);
      const m = (
        await send('post', '/admin/plans', {
          kind: 'MONTH',
          date: day,
          nodeId: A.nodeIds.ORG_REPORTING!.team,
          items: [{ itemType: 'COMMITMENT', metricCode: 'VISIT', value: 1 }],
        }).then(ok)
      ).body.data;
      const sub = (
        await send('post', `/admin/plans/${m.id}/transitions`, { action: 'submit', version: m.version }).then(ok)
      ).body.data;
      await send('post', `/admin/plans/${m.id}/transitions`, { action: 'approve', version: sub.version }, mgr).then(ok);
      const w1 = await weekPlan(A.userId, A.customerIds[10]!, admin, day);
      const w2 = await weekPlan(e2Id, A.customerIds[11]!, admin, day);
      await send('post', `/admin/plans/${w1.id}/transitions`, { action: 'submit', version: w1.version }).then(ok);
      const r2 = await send('post', `/admin/plans/${w2.id}/transitions`, { action: 'submit', version: w2.version });
      expect(`${r2.status}:${r2.body.error?.code}`).toBe('409:EXCEEDS_PARENT');
    });

    it.fails(
      'SEC8-M3 (fixed = 404/400): a recurrence cannot put an out-of-scope customer on a team member’s plan',
      async () => {
        // a customer that belongs to the other branch's manager (not in mgr's customer scope)
        const foreign = A.customerIds[7]!;
        await h.owner.customer.update({ where: { id: foreign }, data: { assignedUserId: otherMgrId } });
        const probe = await get(`/admin/customers/${foreign}`, mgr);
        expect(probe.status).toBe(404); // mgr cannot read this customer directly
        const r = await send(
          'post',
          '/admin/plan-recurrences',
          { ownerUserId: A.userId, customerId: foreign, pattern: 'WEEKLY', weekday: 3, startDate: nextWeekDay },
          mgr,
        );
        expect(r.status, JSON.stringify(r.body.data ?? r.body.error)).not.toBe(200);
      },
    );

    it.fails(
      'SEC8-M4 (fixed = 403): a view-only issue permission cannot write comments or run open transitions',
      async () => {
        // an organization lets its auditors see issues (read-only role)
        await h.owner.role.create({
          data: {
            tenantId: A.tenantId,
            key: 'ISSUE_VIEWER',
            name: 'Issue viewer',
            permissionKeys: ['portal.org.access', 'issue.record.view'],
            status: 'ACTIVE',
            dataScope: 'ORG',
            calculatedChannel: 'WEB',
            confirmedChannel: 'WEB',
            confirmedAt: new Date(),
          },
        });
        await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
        await send('post', '/admin/employees', {
          employeeCode: 'SEC-AUD',
          name: 'Auditor',
          mobile: '9822600003',
          roleKeys: ['ISSUE_VIEWER'],
          placement: { nodeId: A.nodeIds.ORG_REPORTING!.root },
          reason: 'security audit',
        }).expect(200);
        const auditor = await webOtpLogin(h, A.code, '9822600003');
        const issue = (await send('post', '/mobile/issues', { title: 'Credit limit' }, field).expect(200)).body.data;
        expect((await get(`/admin/issues/${issue.id}`, auditor)).status).toBe(200);
        const c = await send('post', `/admin/issues/${issue.id}/comments`, { body: 'auditor writes' }, auditor);
        expect(c.status).toBe(403);
      },
    );

    it.fails('SEC8-M5 (fixed = 409): a PUBLISHED target changed after its approval needs a new approval', async () => {
      // the manager sets and publishes the team target; the organization wants the admin to approve every publish
      await grantToRole(h, A.tenantId, 'MANAGER', ['target.record.edit', 'target.record.publish']);
      const m2 = await webLogin(h, A.code, '9876543211');
      await send('post', '/admin/studio/approval-rules', {
        key: 'sec_target_publish',
        labels: { en: 'Target publish', hi: 'Target publish', mr: 'Target publish' },
        entityKey: 'target',
        definition: {
          triggerActions: ['publish'],
          steps: [{ route: { type: 'USERS', userIds: [A.adminId] }, mode: 'ANY', slaHours: 2 }],
        },
        reason: 'security audit',
      }).then(ok);
      await send('post', '/admin/studio/approval-rules/sec_target_publish/publish', { version: 1, reason: 'go' }).then(
        ok,
      );
      const t = (
        await send(
          'post',
          '/admin/targets',
          {
            periodKind: 'MONTH',
            date: shift(nextWeekDay, 70),
            typeCode: 'COLLECTION',
            value: 1000,
            nodeId: A.nodeIds.ORG_REPORTING!.team,
          },
          m2,
        ).then(ok)
      ).body.data;
      const pub = (
        await send('post', `/admin/targets/${t.id}/transitions`, { action: 'publish', version: t.version }, m2).then(ok)
      ).body.data;
      expect(pub.status).toBe('PENDING_APPROVAL');
      await send('post', `/approvals/requests/${pub.approvalRequestId}/actions`, {
        action: 'APPROVE',
        version: 1,
        operationId: randomUUID(),
      }).then(ok);
      const approved = (await get(`/admin/targets/${t.id}`, m2).then(ok)).body.data;
      expect(approved.status).toBe('PUBLISHED');
      // the approved value is replaced without a new approval
      const r = await send('patch', `/admin/targets/${t.id}`, { version: approved.version, value: 1, reason: 'x' }, m2);
      expect(r.status).toBe(409);
    });

    it.fails(
      'SEC8-M6 (fixed = approval): RESCHEDULE / REASSIGN cannot move work to a later week around the carry_forward approval rule',
      async () => {
        await rulesOff();
        await send('post', '/admin/studio/approval-rules', {
          key: 'sec_cf',
          labels: { en: 'Carry forward', hi: 'Carry forward', mr: 'Carry forward' },
          entityKey: 'carry_forward',
          definition: {
            triggerActions: ['carry_forward'],
            steps: [{ route: { type: 'USERS', userIds: [A.adminId] }, mode: 'ANY', slaHours: 2 }],
          },
          reason: 'security audit',
        }).expect(201);
        await send('post', '/admin/studio/approval-rules/sec_cf/publish', { version: 1, reason: 'go' }).expect(201);
        const today = A.today;
        await send(
          'post',
          '/admin/plans',
          {
            kind: 'WEEK',
            date: today,
            ownerUserId: e2Id,
            items: [
              { itemType: 'VISIT', customerId: A.customerIds[2]!, date: today },
              { itemType: 'VISIT', customerId: A.customerIds[3]!, date: today },
            ],
          },
          mgr,
        ).expect(200);
        const ev = (
          await send('post', '/admin/replanning-events', { userId: e2Id, fromDate: today, toDate: today }, mgr).expect(
            200,
          )
        ).body.data;
        expect(ev.affected.length).toBe(2);
        const [x1, x2] = ev.affected as { id: string; version: number }[];
        const cf = await send(
          'post',
          `/admin/exceptions/${x1!.id}/actions`,
          { version: x1!.version, action: 'CARRY_FORWARD', date: shift(today, 7) },
          mgr,
        ).expect(200);
        expect(cf.body.data.approvalRequestId).toBeTruthy(); // the rule applies to carry-forward
        const rs = await send(
          'post',
          `/admin/exceptions/${x2!.id}/actions`,
          { version: x2!.version, action: 'RESCHEDULE', date: shift(today, 7) },
          mgr,
        );
        expect(rs.body.data?.approvalRequestId ?? null, JSON.stringify(rs.body.data?.status)).toBeTruthy();
      },
    );

    // ───────────────────────── checks expected to pass (regression guards) ─────────────────────────

    it('cross-tenant ids in bodies: copy from, change-request decide / cancel, mixed-tenant bulk actions', async () => {
      await rulesOff();
      // A: an approved weekly plan with a pending change request
      const p = await weekPlan(A.userId, A.customerIds[8]!, admin, shift(nextWeekDay, 21));
      let s = (
        await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }).expect(200)
      ).body.data;
      s = (
        await send('post', `/admin/plans/${p.id}/transitions`, { action: 'approve', version: s.version }, mgr).expect(
          200,
        )
      ).body.data;
      const cr = (
        await send('post', `/admin/plans/${p.id}/change-requests`, {
          version: s.version,
          reason: 'shop moved',
          remove: [s.items[0].id],
        }).expect(200)
      ).body.data;
      expect(cr.status).toBe('PENDING');
      // B: own weekly plan, then tries A's ids
      const bPlan = (
        await send(
          'post',
          '/admin/plans',
          { kind: 'WEEK', date: shift(nextWeekDay, 21), ownerUserId: B.userId },
          adminB,
        ).expect(200)
      ).body.data;
      const copy = await send(
        'post',
        `/admin/plans/${bPlan.id}/copy`,
        { version: bPlan.version, sourcePlanId: p.id },
        adminB,
      );
      expect(copy.status).toBe(404);
      const dec = await send(
        'post',
        `/admin/plan-change-requests/${cr.id}/decision`,
        { decision: 'APPROVE', version: cr.version },
        adminB,
      );
      expect(dec.status).toBe(404);
      const can = await send('post', `/admin/plan-change-requests/${cr.id}/cancel`, { version: cr.version }, adminB);
      expect(can.status).toBe(404);
      const tpl = await send('post', '/admin/plan-templates', { name: 'steal', fromPlanId: p.id }, adminB);
      expect(tpl.status).toBe(404);
      // the requester cannot decide their own request; the out-of-branch manager cannot see it
      const self = await send(
        'post',
        `/admin/plan-change-requests/${cr.id}/decision`,
        { decision: 'APPROVE', version: cr.version },
        admin,
      );
      expect(self.status).toBe(403);
      expect((await h.owner.planChangeRequest.findUniqueOrThrow({ where: { id: cr.id } })).status).toBe('PENDING');
      // mixed-tenant bulk: B's admin names an A exception next to nothing of its own → NOT_FOUND per item
      const ex = await h.owner.exceptionEvent.findFirst({ where: { tenantId: A.tenantId, status: 'OPEN' } });
      if (ex) {
        const bulk = await send(
          'post',
          '/admin/exceptions/bulk-actions',
          {
            items: [
              { id: ex.id, version: ex.version },
              { id: randomUUID(), version: 1 },
            ],
            action: 'CLOSE',
            reason: 'x',
          },
          adminB,
        ).expect(200);
        expect(bulk.body.data.map((r: { error: { code: string } }) => r.error?.code)).toEqual([
          'NOT_FOUND',
          'NOT_FOUND',
        ]);
        expect((await h.owner.exceptionEvent.findUniqueOrThrow({ where: { id: ex.id } })).version).toBe(ex.version);
      }
    });

    it('employee: the phone cannot propose changes to someone else’s plan, nor act on exceptions', async () => {
      await rulesOff();
      const p = await weekPlan(A.managerId, A.customerIds[9]!, admin, shift(nextWeekDay, 28));
      const r = await send(
        'post',
        `/mobile/plans/${p.id}/change-requests`,
        { version: p.version, reason: 'x', remove: [] },
        field,
      );
      expect([403, 404]).toContain(r.status);
      const ex = await h.owner.exceptionEvent.findFirst({ where: { tenantId: A.tenantId } });
      if (ex) {
        const a = await send(
          'post',
          `/mobile/exceptions/${ex.id}/actions`,
          { version: ex.version, action: 'CLOSE', reason: 'x' },
          field,
        );
        expect(a.status).toBe(403);
      }
      // field user's pull returns only own plans
      const pull = await get('/mobile/sync/pull?dataset=plans', field).expect(200);
      const owners = (pull.body.data.changes as { record?: { ownerUserId?: string } }[])
        .map((c) => c.record?.ownerUserId)
        .filter(Boolean);
      expect(owners.every((o) => o === A.userId)).toBe(true);
    });

    it('suspended organization and revoked device are refused on the new mobile routes and the plans dataset', async () => {
      const C = await seedTestTenant(h, 'P8U');
      const s = await login(h, C.code);
      expect((await get('/mobile/plans', s)).status).toBe(200);
      await h.owner.tenant.update({ where: { id: C.tenantId }, data: { status: 'SUSPENDED' } });
      for (const p of ['/mobile/plans', '/mobile/targets/me', '/mobile/issues', '/mobile/sync/pull?dataset=plans'])
        expect((await get(p, s)).status, p).toBeGreaterThanOrEqual(401);
      await h.owner.tenant.update({ where: { id: C.tenantId }, data: { status: 'ACTIVE' } });
      const ca = await webLogin(h, C.code, C.adminEmail, DEMO_PASSWORD);
      const dev = (await get('/admin/devices?status=ACTIVE&pageSize=10', ca).expect(200)).body.data[0];
      await send('post', `/admin/devices/${dev.id}/revoke`, { reason: 'lost', wipe: false }, ca).expect(200);
      for (const p of ['/mobile/plans', '/mobile/issues', '/mobile/sync/pull?dataset=plans'])
        expect((await get(p, s)).status, p).toBeGreaterThanOrEqual(401);
    });
  },
);
