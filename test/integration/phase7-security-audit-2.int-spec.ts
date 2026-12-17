import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { ImportRunner } from '../../src/imports/import-runner.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const api = '/api/v1';

/**
 * Phase 7 security audit 2 (docs/generated/PHASE7_SECURITY_AUDIT_2.md) — attack specs for the post-audit changes
 * (744119f, e146b42, 5489b18): dated role history, module settings, next codes, customer deactivation effects,
 * org lookup throttle. Every SEC2-xx case asserts the secure behaviour of its fix (all findings closed 2026-12-17).
 */
describeDb('Phase 7 security audit 2 (attack specs)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let manager: WebSession;

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const send = (m: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}/admin${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'S2A');
    B = await seedTestTenant(h, 'S2B');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
  });
  afterAll(async () => h.close());

  // ── role_assignment_history ──
  it('role history: other organization 404, manager outside scope 404, in-scope 200', async () => {
    await get(`/employees/${A.adminId}/role-history`).expect(200);
    await get(`/employees/${A.adminId}/role-history`, adminB).expect(404);
    await get(`/employees/${A.adminId}/as-of?date=2026-01-01`, adminB).expect(404);
    // the org admin is outside the manager's reporting subtree
    await get(`/employees/${A.adminId}/role-history`, manager).expect(404);
  });

  it('role history: RLS — tenant B context sees none of A rows; closed periods immutable', async () => {
    const appDb = new pg.Client({ connectionString: h.appUrl });
    await appDb.connect();
    try {
      await appDb.query('BEGIN');
      await appDb.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [B.tenantId]);
      const r = await appDb.query(`SELECT count(*)::int AS n FROM role_assignment_history WHERE tenant_id = $1`, [
        A.tenantId,
      ]);
      expect(r.rows[0].n).toBe(0);
      await expect(appDb.query(`DELETE FROM role_assignment_history`)).rejects.toThrow(/permission denied/);
      await appDb.query('ROLLBACK');
    } finally {
      await appDb.end();
    }
  });

  // SEC2-L2: the API role cannot write the history table; only the SECURITY DEFINER trigger / end function can.
  it('SEC2-L2 role history: the API role cannot insert a forged period nor close an open one', async () => {
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'ORG_ADMIN' } });
    const appDb = new pg.Client({ connectionString: h.appUrl });
    await appDb.connect();
    const inTx = async (fn: () => Promise<unknown>) => {
      await appDb.query('BEGIN');
      try {
        await appDb.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [A.tenantId]);
        await fn();
      } finally {
        await appDb.query('ROLLBACK');
      }
    };
    try {
      await inTx(() =>
        expect(
          appDb.query(
            `INSERT INTO role_assignment_history (tenant_id, user_id, role_id, valid_from, valid_to, source)
             VALUES ($1, $2, $3, now() - interval '30 days', now() - interval '29 days', 'USER_ROLES')`,
            [A.tenantId, A.userId, role.id],
          ),
        ).rejects.toThrow(/permission denied/),
      );
      await inTx(() =>
        expect(
          appDb.query(`UPDATE role_assignment_history SET valid_to = now() WHERE user_id = $1 AND valid_to IS NULL`, [
            A.adminId,
          ]),
        ).rejects.toThrow(/permission denied/),
      );
      // the exit function closes the periods of EXITED people only
      await inTx(() =>
        expect(
          appDb.query(`SELECT role_assignment_history_end($1::uuid, now(), NULL, 'forged')`, [A.adminId]),
        ).rejects.toThrow(/has not exited/),
      );
      // without a tenant context it refuses
      await appDb.query('BEGIN');
      try {
        await expect(
          appDb.query(`SELECT role_assignment_history_end($1::uuid, now(), NULL, 'forged')`, [A.adminId]),
        ).rejects.toThrow(/no tenant context/);
      } finally {
        await appDb.query('ROLLBACK');
      }
    } finally {
      await appDb.end();
    }
    expect(
      await h.owner.roleAssignmentHistory.count({ where: { tenantId: A.tenantId, userId: A.adminId, validTo: null } }),
    ).toBeGreaterThan(0);
  });

  // SEC2-L1: role history shows who changed a role and why only to role / employee administrators.
  it('SEC2-L1 role history: reason / actor are null for an employee.record.view holder without role rights', async () => {
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
    await h.owner.roleAssignmentHistory.create({
      data: {
        tenantId: A.tenantId,
        userId: A.userId,
        roleId: role.id,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
        validTo: new Date('2026-02-01T00:00:00.000Z'),
        source: 'USER_ROLES',
        reason: 'HR: performance review note',
        actorUserId: A.adminId,
        endedSource: 'USER_ROLES',
        endedReason: 'HR: disciplinary note',
        endedByUserId: A.adminId,
      },
    });
    type Row = { reason: string | null; actor: unknown; endedReason: string | null; endedBy: unknown };
    const byManager = (await get(`/employees/${A.userId}/role-history`, manager).expect(200)).body.data as Row[];
    expect(byManager.length).toBeGreaterThan(0);
    for (const r of byManager) expect(r).toMatchObject({ reason: null, actor: null, endedReason: null, endedBy: null });
    const byAdmin = (await get(`/employees/${A.userId}/role-history`).expect(200)).body.data as Row[];
    expect(byAdmin).toContainEqual(
      expect.objectContaining({
        reason: 'HR: performance review note',
        actor: { id: A.adminId, name: expect.any(String) },
        endedReason: 'HR: disciplinary note',
      }),
    );
  });

  // SEC2-L3: exited people never gain a new open role period.
  it('SEC2-L3 exited people: role reassignment skips them; setting their roles is INVALID_TRANSITION', async () => {
    const e = (
      await send('post', '/employees', {
        name: 'Exit Person',
        mobile: '9822799001',
        roleKeys: ['FIELD_EMPLOYEE'],
        reason: 'Hired',
      }).expect(200)
    ).body.data as { id: string };
    const extra = await h.owner.role.create({
      data: { tenantId: A.tenantId, key: `SEC2L3_${Date.now()}`, name: 'Temp role', status: 'ACTIVE' },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: e.id, roleId: extra.id } });
    await send('post', `/employees/${e.id}/exit`, { kind: 'EXIT', reason: 'Resigned' }).expect(200);
    const open = () =>
      h.owner.roleAssignmentHistory.count({ where: { tenantId: A.tenantId, userId: e.id, validTo: null } });
    expect(await open()).toBe(0);

    // setRoles on an exited person
    const u = await h.owner.user.findUniqueOrThrow({ where: { id: e.id } });
    const mgr = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'MANAGER' } });
    const r = await send('put', `/users/${e.id}/roles`, { roleIds: [mgr.id], reason: 'x', version: u.version });
    expect(r.body.error?.code).toBe('INVALID_TRANSITION');
    expect(await open()).toBe(0);

    // role deactivation with reassignment: the exited holder gets nothing new
    const live = await h.owner.role.findUniqueOrThrow({ where: { id: extra.id } });
    await send('post', `/roles/${extra.id}/deactivate`, {
      reason: 'Role retired',
      version: live.version,
      reassignToRoleId: mgr.id,
    }).expect(200);
    expect(await h.owner.userRole.count({ where: { tenantId: A.tenantId, userId: e.id, roleId: mgr.id } })).toBe(0);
    expect(await open()).toBe(0);
  });

  // ── module settings ──
  it('modules: manager without org.profile.view / org.module.manage is denied; settings need org.policy.manage', async () => {
    await get('/modules', manager).expect(403);
    await send('patch', '/modules/customers', { enabled: false, version: 0, reason: 'x' }, manager).expect(403);
    await grantToRole(h, A.tenantId, 'MANAGER', ['org.module.manage']);
    const list = (await get('/modules', manager).expect(200)).body.data;
    const cust = list.modules.find((m: { key: string }) => m.key === 'customers');
    // org.module.manage alone may switch but not change policy settings
    const r = await send(
      'patch',
      '/modules/customers',
      {
        settings: { customer: { maxContacts: 2 } },
        policyVersion: list.policyVersion,
        version: cust.version,
        reason: 'x',
      },
      manager,
    ).expect(403);
    expect(r.body.error.details).toMatchObject({ permission: 'org.policy.manage' });
    // a section that is not the module's own is rejected (no backdoor to gps / attendance policy)
    await send('patch', '/modules/customers', {
      settings: { gps: { intervalSeconds: 5 } },
      policyVersion: list.policyVersion,
      version: cust.version,
      reason: 'x',
    }).expect(400);
  });

  it('modules: organization B switching a module never touches organization A', async () => {
    const before = await h.owner.tenantModuleSetting.count({ where: { tenantId: A.tenantId } });
    const listB = (await get('/modules', adminB).expect(200)).body.data;
    const vB = listB.modules.find((m: { key: string }) => m.key === 'visits').version;
    await send('patch', '/modules/visits', { enabled: false, version: vB, reason: 'B only' }, adminB).expect(200);
    expect(await h.owner.tenantModuleSetting.count({ where: { tenantId: A.tenantId } })).toBe(before);
    const a = (await get('/modules').expect(200)).body.data.modules.find((m: { key: string }) => m.key === 'visits');
    expect(a).toMatchObject({ orgEnabled: true, enabled: true });
  });

  // ── next codes ──
  it('next-codes: needs org.profile.view; counters are per organization', async () => {
    await get('/org-settings/next-codes', manager).expect(403);
    const a = (await get('/org-settings/next-codes').expect(200)).body.data;
    const b = (await get('/org-settings/next-codes', adminB).expect(200)).body.data;
    await send('post', '/customers', { name: 'Counter Probe', reason: 'x' }).expect(200);
    expect((await get('/org-settings/next-codes', adminB).expect(200)).body.data).toEqual(b);
    if (a.customerCode !== null)
      expect((await get('/org-settings/next-codes').expect(200)).body.data.customerCode).not.toBe(a.customerCode);
  });

  // ── customer deactivation through import (SEC2-M1) ──
  it('SEC2-M1 import cannot change a customer status without customer.record.deactivate', async () => {
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'ORG_ADMIN' } });
    await h.owner.role.update({
      where: { id: role.id },
      data: { permissionKeys: role.permissionKeys.filter((k) => k !== 'customer.record.deactivate') },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    try {
      const c = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, id: A.customerIds[0]! } });
      const visit = await h.owner.visit.findFirstOrThrow({ where: { tenantId: A.tenantId, customerId: c.id } });
      const job = (
        await h
          .http()
          .post(`${api}/admin/imports/customer?fileName=s.csv&mode=COMMIT`)
          .set(admin.headers)
          .set('Content-Type', 'text/csv')
          .send(Buffer.from(`customer_code,name,status\n${c.code},${c.name},CLOSED\n`))
          .expect(202)
      ).body.data;
      await h.app.get(ImportRunner).idle();
      const done = (await get(`/imports/${job.id}`).expect(200)).body.data;
      expect(done.updatedCount ?? 0).toBe(0);
      const rows = (await get(`/imports/${job.id}/rows`).expect(200)).body.data as {
        status: string;
        errors: { column: string | null; code: string }[];
      }[];
      expect(rows[0]).toMatchObject({ status: 'FAILED', errors: [{ column: 'status', code: 'FORBIDDEN' }] });
      expect((await h.owner.customer.findUniqueOrThrow({ where: { id: c.id } })).status).toBe(c.status);
      expect((await h.owner.visit.findUniqueOrThrow({ where: { id: visit.id } })).status).toBe(visit.status);
    } finally {
      await h.owner.role.update({ where: { id: role.id }, data: { permissionKeys: role.permissionKeys } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    }
  });

  // ── deactivation cancels only visits the actor may act on (SEC2-M2) ──
  it('SEC2-M2 deactivation keeps visits whose owner is outside the actor scope; cancels pending approvals', async () => {
    await grantToRole(h, A.tenantId, 'MANAGER', ['customer.record.deactivate']);
    const c1 = A.customerIds[1]!;
    const inScope = A.visitIds[1]!; // PLANNED today, owned by the field user (in the manager's subtree)
    const outside = await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        customerId: c1,
        userId: A.adminId, // not in the manager's reporting subtree
        plannedDate: new Date(`${A.today}T00:00:00.000Z`),
        status: 'PLANNED',
      },
    });
    const pending = await h.owner.approvalRequest.create({
      data: {
        tenantId: A.tenantId,
        ruleKey: 'visit_reschedule',
        ruleVersion: 1,
        entityKey: 'visit',
        recordId: inScope,
        recordVersion: 1,
        action: 'request_reschedule',
        requesterUserId: A.userId,
        stepCount: 1,
      },
    });
    const pv = (await send('post', `/customers/${c1}/deactivate/preview`, {}, manager).expect(200)).body.data;
    expect(pv).toMatchObject({ cancellableVisits: 1, keptVisits: 1 });
    const before = (await get(`/customers/${c1}`, manager).expect(200)).body.data;
    const r = (
      await send('post', `/customers/${c1}/deactivate`, { version: before.version, reason: 'Closed' }, manager).expect(
        200,
      )
    ).body.data;
    expect(r.effects).toMatchObject({ visitsCancelled: 1, visitsKept: 1 });
    expect((await h.owner.visit.findUniqueOrThrow({ where: { id: inScope } })).status).toBe('CANCELLED');
    expect((await h.owner.visit.findUniqueOrThrow({ where: { id: outside.id } })).status).toBe('PLANNED');
    const req = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } });
    expect(req.status).toBe('CANCELLED');
    expect(
      await h.owner.approvalAction.count({
        where: { requestId: pending.id, action: 'CANCEL', actorUserId: A.managerId },
      }),
    ).toBe(1);
  });

  it('SEC2-M2 deactivation honours the cancel transition permissions and guard', async () => {
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: A.tenantId, key: 'visit', isPublished: true },
      orderBy: { version: 'desc' },
    });
    type Def = { transitions: { action: string; permissions?: string[]; guard?: unknown }[] };
    const raw = wf.definition as Prisma.InputJsonObject;
    const original = wf.definition as Def;
    const withCancel = (extra: { permissions?: string[]; guard?: unknown }) =>
      h.owner.workflowDefinition.update({
        where: { id: wf.id },
        data: {
          definition: {
            ...original,
            transitions: original.transitions.map((t) => (t.action === 'cancel' ? { ...t, ...extra } : t)),
          } as Prisma.InputJsonObject,
        },
      });
    const deactivate = async (customerId: string): Promise<Record<string, number>> => {
      const before = (await get(`/customers/${customerId}`).expect(200)).body.data;
      return (
        await send('post', `/customers/${customerId}/deactivate`, { version: before.version, reason: 'Closed' }).expect(
          200,
        )
      ).body.data.effects as Record<string, number>;
    };
    const status = async (id: string) => (await h.owner.visit.findUniqueOrThrow({ where: { id } })).status;
    try {
      // a permission the admin does not hold
      await withCancel({ permissions: ['visit.cancel.restricted'] });
      expect(await deactivate(A.customerIds[2]!)).toMatchObject({ visitsCancelled: 0, visitsKept: 1 });
      expect(await status(A.visitIds[2]!)).toBe('PLANNED');
      // a guard that fails
      await withCancel({ guard: { '==': [1, 2] } });
      expect(await deactivate(A.customerIds[3]!)).toMatchObject({ visitsCancelled: 0, visitsKept: 1 });
      expect(await status(A.visitIds[3]!)).toBe('PLANNED');
      // a guard on the actor that passes for the deactivating admin
      await withCancel({ guard: { '==': [{ var: 'actor.id' }, A.adminId] } });
      expect(await deactivate(A.customerIds[4]!)).toMatchObject({ visitsCancelled: 1, visitsKept: 0 });
      expect(await status(A.visitIds[4]!)).toBe('CANCELLED');
    } finally {
      await h.owner.workflowDefinition.update({ where: { id: wf.id }, data: { definition: raw } });
    }
  });

  // ── org lookup throttle (SEC2-M3) ──
  it('SEC2-M3 one IP cannot enumerate organization codes by rotating them', async () => {
    const h2 = await createHarness({ ORG_LOOKUP_RATE_LIMIT_MAX: '3', ORG_LOOKUP_IP_RATE_LIMIT_MAX: '10' });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 40; i++)
        statuses.push(
          (
            await h2
              .http()
              .post(`${api}/auth/discover`)
              .send({ orgCode: `NOPE${i}` })
          ).status,
        );
      // the per-IP ceiling (10) stops the rotation although no single code reached its own limit (3)
      expect(statuses.slice(0, 10).every((x) => x !== 429)).toBe(true);
      expect(statuses.slice(10).every((x) => x === 429)).toBe(true);
    } finally {
      await h2.close();
      Object.assign(process.env, { ORG_LOOKUP_RATE_LIMIT_MAX: '100000', ORG_LOOKUP_IP_RATE_LIMIT_MAX: '100000' });
    }
  });
});
