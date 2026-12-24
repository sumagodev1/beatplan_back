import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { inject } from 'vitest';
import { seedDemoRoles } from '../../prisma/seed-demo.js';
import { DEMO_ROLES } from '../../prisma/seed-rbac.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  WEB,
  webLogin,
  type WebSession,
} from '../support/harness.js';

import { placeUnder } from '../support/hierarchy.js';

const api = '/api/v1';
const CLOSEOUT_MIGRATION = path.resolve(
  import.meta.dirname,
  '../../prisma/migrations/20261216100000_phase4_audit_closeout/migration.sql',
);
type Role = { id: string; version: number; status: string; calculatedChannel: string; scopeMaxDepth: number | null };

/**
 * Phase 4 requirements-audit close-out (TRACEABILITY (g)): P4-B1 per-permission data scope (CR-006), P4-B2 templates
 * hold the access key of their calculated channel, P4-B3 A2.4 demo roles, P4-S2 scope depth, P4-S4 role holders,
 * P4-S5 override layers, P4-S12 tenant audit trail, overrideCount; plus the no-store cache headers (mobile tester).
 */
describeDb('Phase 4 audit close-out', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const send = (s: WebSession, method: 'post' | 'patch' | 'put', p: string, body: object) =>
    h
      .http()
      [method](`${api}/admin${p}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (s: WebSession, p: string) => h.http().get(`${api}/admin${p}`).set(s.headers);
  const key = () => `R_${randomUUID().slice(0, 8).toUpperCase()}`;

  /** Creates and confirms a role as the Org Admin; returns it ACTIVE. */
  async function activeRole(admin: WebSession, body: Record<string, unknown>): Promise<Role> {
    const c = await send(admin, 'post', '/roles', { key: key(), name: 'R', reason: 'test', ...body }).expect(200);
    const r = c.body.data as Role;
    const ok = await send(admin, 'post', `/roles/${r.id}/confirm-channel`, {
      channel: r.calculatedChannel,
      reason: 'test',
      version: r.version,
    }).expect(200);
    return ok.body.data as Role;
  }
  async function setRoles(admin: WebSession, userId: string, roleIds: string[]) {
    const u = (await get(admin, `/users/${userId}`).expect(200)).body.data as { version: number };
    await send(admin, 'put', `/users/${userId}/roles`, { roleIds, reason: 'test', version: u.version }).expect(200);
  }
  async function newUser(admin: WebSession, mobile: string, reportsTo?: string) {
    const r = await send(admin, 'post', '/users', {
      employeeCode: `E-${randomUUID().slice(0, 6)}`,
      name: `User ${mobile}`,
      mobile,
      roleKeys: ['FIELD_EMPLOYEE'],
    }).expect(200);
    const id = r.body.data.id as string;
    // Phase 5: "reports to" = a node of its own directly below the manager's node.
    if (reportsTo) await placeUnder(h, admin.headers, id, reportsTo, { reason: 'tree' });
    return id;
  }

  describe('P4-B1 per-permission data scope (CR-006 / S04-431)', () => {
    it('ORG reporting role + REPORTING_SUBTREE manager role: no edit / deactivate / export outside the subtree', async () => {
      const T = await seedTestTenant(h, 'PPS');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const outsider = await newUser(admin, '9811111111');
      // MIS-like reporting role at ORG scope (no employee keys) + a manager role at REPORTING_SUBTREE.
      const mis = await activeRole(admin, {
        dataScope: 'ORG',
        permissionKeys: ['portal.org.access', 'report.standard.view', 'report.export.run'],
      });
      const mgrRole = await activeRole(admin, {
        dataScope: 'REPORTING_SUBTREE',
        permissionKeys: [
          'portal.org.access',
          'employee.record.view',
          'employee.record.edit',
          'employee.record.deactivate',
        ],
      });
      await setRoles(admin, T.managerId, [mis.id, mgrRole.id]);
      // the field user holds only keys the manager holds (the target-subset rule is not what is tested here)
      const basic = await activeRole(admin, { dataScope: 'OWN', permissionKeys: ['portal.org.access'] });
      await setRoles(admin, T.userId, [basic.id]);
      const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);

      const me = (await h.http().get(`${api}/auth/me`).set(mgr.headers).expect(200)).body.data;
      expect(me.dataScope).toBe('ORG'); // broadest — display only
      expect(me.scopesByPermission['employee.record.edit']).toEqual({ dataScope: 'REPORTING_SUBTREE', maxDepth: null });
      expect(me.scopesByPermission['report.export.run']).toEqual({ dataScope: 'ORG', maxDepth: null });
      expect(me.roles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ dataScope: 'ORG', scopeMaxDepth: null }),
          expect.objectContaining({ dataScope: 'REPORTING_SUBTREE' }),
        ]),
      );

      const list = (await get(mgr, '/users').expect(200)).body.data as { id: string }[];
      expect(list.map((u) => u.id).sort()).toEqual([T.managerId, T.userId].sort());
      await get(mgr, `/users/${outsider}`).expect(404);
      await send(mgr, 'patch', `/users/${outsider}`, { name: 'Hijacked', reason: 'x', version: 1 }).expect(404);
      await send(mgr, 'patch', `/users/${outsider}`, { status: 'INACTIVE', reason: 'x', version: 1 }).expect(404);
      await send(mgr, 'patch', `/users/${T.adminId}`, { name: 'Hijacked', reason: 'x', version: 1 }).expect(404);
      const csv = await get(mgr, '/users/export.csv').expect(200);
      expect(csv.text).toContain(T.userId);
      expect(csv.text).not.toContain(outsider);
      expect(csv.text).not.toContain(T.adminId);
      const exported = await h.owner.auditLog.findFirst({
        where: { tenantId: T.tenantId, action: 'user.exported', actorUserId: T.managerId },
      });
      expect((exported?.metadata as { scope?: string }).scope).toBe('REPORTING_SUBTREE');
      // in the subtree everything still works
      await send(mgr, 'patch', `/users/${T.userId}`, {
        name: 'Renamed',
        reason: 'x',
        version: (await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).version,
      }).expect(200);

      // The ORG role now also grants employee.record.view: viewing widens, editing / deactivating does not.
      const misNow = (await get(admin, `/roles/${mis.id}`).expect(200)).body.data as Role & {
        permissionKeys: string[];
      };
      await send(admin, 'patch', `/roles/${mis.id}`, {
        permissionKeys: [...misNow.permissionKeys, 'employee.record.view'],
        reason: 'view all',
        version: misNow.version,
      }).expect(200);
      await get(mgr, `/users/${outsider}`).expect(200);
      await send(mgr, 'patch', `/users/${outsider}`, { name: 'Hijacked', reason: 'x', version: 1 }).expect(404);
      await send(mgr, 'patch', `/users/${outsider}`, { status: 'INACTIVE', reason: 'x', version: 1 }).expect(404);
      const out = await h.owner.user.findUniqueOrThrow({ where: { id: outsider } });
      expect(out).toMatchObject({ status: 'ACTIVE' });
      expect(out.name).not.toBe('Hijacked');
      // export = view (ORG now) ∩ export (ORG) → ORG: legitimately everyone
      expect((await get(mgr, '/users/export.csv').expect(200)).text).toContain(outsider);
    });

    it('giving / managing beyond the actor’s scope FOR THAT permission → 403 SCOPE_ESCALATION', async () => {
      const T = await seedTestTenant(h, 'PPE');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const keys = ['portal.org.access', 'employee.record.view', 'employee.record.edit', 'role.record.view'];
      const broadOther = await activeRole(admin, { dataScope: 'ORG', permissionKeys: ['portal.org.access'] });
      const sub = await activeRole(admin, { dataScope: 'REPORTING_SUBTREE', permissionKeys: keys });
      // the target role carries employee.record.view at ORG — broader than the actor's view scope (subtree), even
      // though the actor's broadest scope is ORG (from a role WITHOUT that key)
      const wide = await activeRole(admin, {
        dataScope: 'ORG',
        permissionKeys: ['portal.org.access', 'employee.record.view'],
      });
      await setRoles(admin, T.managerId, [broadOther.id, sub.id]);
      // the target holds only keys the actor holds, so the permission-subset rule passes and the scope rule decides
      const basic = await activeRole(admin, { dataScope: 'OWN', permissionKeys: ['portal.org.access'] });
      await setRoles(admin, T.userId, [basic.id]);
      const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const field = (await get(mgr, `/users/${T.userId}`).expect(200)).body.data as { version: number };
      const r = await send(mgr, 'put', `/users/${T.userId}/roles`, {
        roleIds: [wide.id],
        reason: 'x',
        version: field.version,
      });
      expect(r.status).toBe(403);
      expect(r.body.error.details).toMatchObject({
        reason: 'SCOPE_ESCALATION',
        dataScope: 'ORG',
        scopedPermission: 'employee.record.view',
      });
    });
  });

  describe('P4-S2 scope depth (CR-002) and P4-B2 templates', () => {
    it('REPORTING_SUBTREE with max depth 1 sees direct reports only; depth only on subtree scopes', async () => {
      const T = await seedTestTenant(h, 'DEP');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      // A 4th level below the field user's team (the seeded tree has 3; the plan depth is raised for the test).
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 5 } });
      await send(admin, 'post', '/hierarchy/trees/ORG_REPORTING/levels', {
        key: 'BEAT',
        labels: { en: 'Beat' },
        reason: 'deeper tree',
      }).expect(200);
      const grandchild = await newUser(admin, '9833333333', T.userId); // manager → field → grandchild
      const bad = await send(admin, 'post', '/roles', {
        key: key(),
        name: 'X',
        dataScope: 'ORG',
        scopeMaxDepth: 1,
        permissionKeys: ['portal.org.access'],
        reason: 'x',
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error.details).toEqual([expect.objectContaining({ path: 'scopeMaxDepth' })]);
      const direct = await activeRole(admin, {
        dataScope: 'REPORTING_SUBTREE',
        scopeMaxDepth: 1,
        permissionKeys: ['portal.org.access', 'employee.record.view'],
      });
      expect(direct.scopeMaxDepth).toBe(1);
      await setRoles(admin, T.managerId, [direct.id]);
      const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const ids = async () => ((await get(mgr, '/users').expect(200)).body.data as { id: string }[]).map((u) => u.id);
      expect((await ids()).sort()).toEqual([T.managerId, T.userId].sort());
      await get(mgr, `/users/${grandchild}`).expect(404);
      const me = (await h.http().get(`${api}/auth/me`).set(mgr.headers).expect(200)).body.data;
      expect(me.scopesByPermission['employee.record.view']).toEqual({ dataScope: 'REPORTING_SUBTREE', maxDepth: 1 });
      // whole subtree again
      await send(admin, 'patch', `/roles/${direct.id}`, {
        scopeMaxDepth: null,
        reason: 'x',
        version: direct.version,
      }).expect(200);
      expect(await ids()).toContain(grandchild);
    });

    it('from template: Team Leader = Web + Mobile, manager web key, depth 1; Business Head holds portal.mobile.access', async () => {
      const T = await seedTestTenant(h, 'TPL');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const tl = (
        await send(admin, 'post', '/roles/from-template', { templateKey: 'TEAM_LEADER', reason: 'x' }).expect(200)
      ).body.data as Role & { permissionKeys: string[] };
      expect(tl).toMatchObject({ calculatedChannel: 'BOTH', scopeMaxDepth: 1, dataScope: 'REPORTING_SUBTREE' });
      expect(tl.permissionKeys).toContain('portal.manager.access');
      const bh = (
        await send(admin, 'post', '/roles/from-template', { templateKey: 'BUSINESS_HEAD', reason: 'x' }).expect(200)
      ).body.data as Role & { permissionKeys: string[] };
      expect(bh.calculatedChannel).toBe('BOTH');
      expect(bh.permissionKeys).toContain('portal.mobile.access');
      const templates = (await get(admin, '/role-templates').expect(200)).body.data as {
        key: string;
        scopeMaxDepth: number | null;
      }[];
      expect(templates.find((t) => t.key === 'TEAM_LEADER')!.scopeMaxDepth).toBe(1);
    });

    it('migration data step: template roles that lack the access key of a channel they calculate get it (no reconfirmation)', async () => {
      const T = await seedTestTenant(h, 'MIG');
      const mk = (templateKey: string, keys: string[]) =>
        h.owner.role.create({
          data: {
            tenantId: T.tenantId,
            key: `${templateKey}_${randomUUID().slice(0, 4).toUpperCase()}`,
            name: templateKey,
            dataScope: 'REPORTING_SUBTREE',
            permissionKeys: keys,
            calculatedChannel: 'BOTH',
            confirmedChannel: 'BOTH',
            status: 'ACTIVE',
            templateKey,
          },
        });
      const bh = await mk('BUSINESS_HEAD', ['portal.org.access', 'dashboard.org.view']);
      const tl = await mk('TEAM_LEADER', ['portal.mobile.access', 'visit.record.view']);
      const custom = await mk('TEAM_LEADER', ['portal.mobile.access', 'portal.employee.access', 'visit.record.view']);
      const oa = await h.owner.role.findFirstOrThrow({ where: { tenantId: T.tenantId, key: 'ORG_ADMIN' } });
      await h.owner.role.update({
        where: { id: oa.id },
        data: { permissionKeys: oa.permissionKeys.filter((k) => k !== 'audit.log.export') },
      });
      const before = await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } });
      const sql = readFileSync(CLOSEOUT_MIGRATION, 'utf8');
      const client = new pg.Client({ connectionString: inject('ownerUrl') });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql.slice(sql.indexOf('-- 5)')));
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        await client.end();
      }
      const after = async (id: string) => h.owner.role.findUniqueOrThrow({ where: { id } });
      expect((await after(bh.id)).permissionKeys).toContain('portal.mobile.access');
      expect((await after(tl.id)).permissionKeys).toContain('portal.manager.access');
      expect(await after(tl.id)).toMatchObject({ status: 'ACTIVE', confirmedChannel: 'BOTH', version: tl.version + 1 });
      expect((await after(custom.id)).version).toBe(custom.version); // already had a web key → untouched
      expect((await after(oa.id)).permissionKeys).toContain('audit.log.export');
      const hist = await h.owner.roleVersion.findMany({ where: { roleId: bh.id } });
      expect(hist).toEqual([expect.objectContaining({ action: 'permissions_changed', actorUserId: null })]);
      expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } })).authzVersion).toBe(
        before.authzVersion + 1,
      );
    });
  });

  describe('P4-B3 A2.4 example roles', () => {
    it('demo seed: every example role is ACTIVE on its A2.4 channel; the API calculates the same channel', async () => {
      const T = await seedTestTenant(h, 'A24');
      await seedDemoRoles(h.owner, T.tenantId);
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const roles = (await get(admin, '/roles').expect(200)).body.data as (Role & {
        key: string;
        confirmedChannel: string;
      })[];
      for (const d of DEMO_ROLES) {
        const r = roles.find((x) => x.key === d.key);
        expect(r, d.key).toMatchObject({
          status: 'ACTIVE',
          calculatedChannel: d.expectedChannel,
          confirmedChannel: d.expectedChannel,
        });
        // calculated by the server from the same keys (not just the seed's own calculation)
        const c = await send(admin, 'post', '/roles', {
          key: key(),
          name: d.name,
          dataScope: d.dataScope,
          permissionKeys: d.permissionKeys,
          reason: 'A2.4',
        }).expect(200);
        expect(c.body.data.calculatedChannel, d.key).toBe(d.expectedChannel);
      }
      // idempotent
      await seedDemoRoles(h.owner, T.tenantId);
      expect(
        await h.owner.role.count({ where: { tenantId: T.tenantId, key: { in: DEMO_ROLES.map((r) => r.key) } } }),
      ).toBe(DEMO_ROLES.length);
    });
  });

  describe('P4-S4 role holders, overrideCount, P4-S1 / P4-S5 policies', () => {
    it('GET /admin/users?roleId= lists the holders; role rows carry overrideCount', async () => {
      const T = await seedTestTenant(h, 'HLD');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const roles = (await get(admin, '/roles').expect(200)).body.data as (Role & {
        key: string;
        overrideCount: number;
      })[];
      const mgr = roles.find((r) => r.key === 'MANAGER')!;
      expect(mgr.overrideCount).toBe(0);
      const holders = (await get(admin, `/users?roleId=${mgr.id}`).expect(200)).body.data as { id: string }[];
      expect(holders.map((u) => u.id)).toEqual([T.managerId]);
      await get(admin, `/users?roleId=not-a-uuid`).expect(400);
      await send(admin, 'put', `/roles/${mgr.id}/policy-overrides`, {
        policy: { visit: { radiusM: 150 }, gps: { accuracyThresholdM: 30 } },
        reason: 'x',
        version: 0,
      }).expect(200);
      const again = (await get(admin, '/roles').expect(200)).body.data as { key: string; overrideCount: number }[];
      expect(again.find((r) => r.key === 'MANAGER')!.overrideCount).toBe(2);
      expect((await get(admin, `/roles/${mgr.id}`).expect(200)).body.data.overrideCount).toBe(2);
    });

    it('tracking fields exist; the organization can switch the role / employee override layers off', async () => {
      const T = await seedTestTenant(h, 'LYR');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const org = (await get(admin, '/policies').expect(200)).body.data as {
        policy: Record<string, Record<string, unknown>>;
        effective: Record<string, Record<string, unknown>>;
        fields: { path: string; orgOnly: boolean }[];
        version: number;
      };
      const paths = org.fields.map((f) => f.path);
      expect(paths).toEqual(
        expect.arrayContaining(['gps.trackingDays', 'gps.trackingStart', 'gps.trackingEnd', 'gps.accuracyThresholdM']),
      );
      expect(org.fields.find((f) => f.path === 'overrides.roleLayerEnabled')!.orgOnly).toBe(true);
      expect(org.effective.overrides).toEqual({ roleLayerEnabled: true, employeeLayerEnabled: true });
      const roles = (await get(admin, '/roles').expect(200)).body.data as (Role & { key: string })[];
      const fieldRole = roles.find((r) => r.key === 'FIELD_EMPLOYEE')!;
      // org-only paths can never be set by an override
      const orgOnly = await send(admin, 'put', `/roles/${fieldRole.id}/policy-overrides`, {
        policy: { overrides: { employeeLayerEnabled: false } },
        reason: 'x',
        version: 0,
      });
      expect(orgOnly.status).toBe(400);
      await send(admin, 'put', `/roles/${fieldRole.id}/policy-overrides`, {
        policy: { visit: { radiusM: 120 } },
        reason: 'x',
        version: 0,
      }).expect(200);
      const eff = async () =>
        (await get(admin, `/users/${T.userId}/effective-policy`).expect(200)).body.data as {
          sources: Record<string, string>;
        };
      expect((await eff()).sources['visit.radiusM']).toBe('ROLE:FIELD_EMPLOYEE');
      await send(admin, 'put', '/policies', {
        policy: { ...org.policy, overrides: { roleLayerEnabled: false, employeeLayerEnabled: false } },
        reason: 'layers off',
        version: org.version,
      }).expect(200);
      expect((await eff()).sources['visit.radiusM']).not.toBe('ROLE:FIELD_EMPLOYEE');
      const refused = await send(admin, 'put', `/roles/${fieldRole.id}/policy-overrides`, {
        policy: { visit: { radiusM: 130 } },
        reason: 'x',
        version: 1,
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error.details).toMatchObject({ reason: 'OVERRIDE_LAYER_DISABLED', layer: 'ROLE' });
      const user = await send(admin, 'put', `/users/${T.userId}/policy-overrides`, {
        policy: { visit: { radiusM: 130 } },
        reason: 'x',
        version: 0,
      });
      expect(user.body.error.details).toMatchObject({ reason: 'OVERRIDE_LAYER_DISABLED', layer: 'USER' });
      // clearing is always allowed
      await send(admin, 'put', `/roles/${fieldRole.id}/policy-overrides`, {
        policy: {},
        reason: 'x',
        version: 1,
      }).expect(200);
    });
  });

  describe('P4-S12 tenant audit trail', () => {
    it('audit.log.view reads (filtered, paged, scoped); export needs audit.log.export and is audited', async () => {
      const T = await seedTestTenant(h, 'AUD');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const outsider = await newUser(admin, '9844444444');
      await send(admin, 'patch', `/users/${outsider}`, {
        name: 'Out Sider',
        reason: 'rename outsider',
        version: (await h.owner.user.findUniqueOrThrow({ where: { id: outsider } })).version,
      }).expect(200);
      await send(admin, 'patch', `/users/${T.userId}`, {
        name: 'In Side',
        reason: 'rename field',
        version: (await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).version,
      }).expect(200);
      const all = await get(admin, '/audit-logs?action=user.&pageSize=50').expect(200);
      expect(all.body.pagination).toMatchObject({ page: 1 });
      const rows = all.body.data as { action: string; entityId: string; actorName: string; reason: string }[];
      expect(rows.every((r) => r.action.startsWith('user.'))).toBe(true);
      expect(rows.map((r) => r.entityId)).toEqual(expect.arrayContaining([outsider, T.userId]));
      expect(rows[0]!.actorName).toBe('Org Admin');
      const filtered = (await get(admin, `/audit-logs?entity=user&entityId=${outsider}`).expect(200)).body.data as {
        entityId: string;
      }[];
      expect(filtered.length).toBeGreaterThan(0);
      expect(filtered.every((r) => r.entityId === outsider)).toBe(true);
      // Phase 11: a filter year outside the configured range (default 1900–2199) is a field error; the last year in
      // range still finds nothing
      await get(admin, `/audit-logs?from=${encodeURIComponent('2999-01-01T00:00:00Z')}`).expect(400);
      const future = (await get(admin, `/audit-logs?from=${encodeURIComponent('2199-01-01T00:00:00Z')}`).expect(200))
        .body.data;
      expect(future).toEqual([]);

      // a subtree-scoped auditor sees rows about / by its subtree only, and cannot export without audit.log.export
      const viewer = await activeRole(admin, {
        dataScope: 'REPORTING_SUBTREE',
        permissionKeys: ['portal.org.access', 'audit.log.view'],
      });
      await setRoles(admin, T.managerId, [viewer.id]);
      const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const seen = (await get(mgr, '/audit-logs?entity=user&pageSize=100').expect(200)).body.data as {
        entityId: string;
      }[];
      expect(seen.map((r) => r.entityId)).toContain(T.userId);
      expect(seen.map((r) => r.entityId)).not.toContain(outsider);
      const denied = await get(mgr, '/audit-logs/export.csv');
      expect(denied.status).toBe(403);
      expect(denied.body.error.details).toMatchObject({ permission: 'audit.log.export' });

      const csv = await get(admin, '/audit-logs/export.csv?action=user.').expect(200);
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.text).toContain('rename outsider');
      const audited = await h.owner.auditLog.findFirst({ where: { tenantId: T.tenantId, action: 'audit.exported' } });
      expect(audited).toMatchObject({ actorUserId: T.adminId, entityId: 'audit_logs' });
      await get(admin, '/audit-logs?from=yesterday').expect(400);
    });
  });

  describe('HTTP caching (mobile tester, iOS URL cache)', () => {
    it('every API response is Cache-Control: no-store + Pragma: no-cache (auth, /mobile, /me, /admin, errors, CSV)', async () => {
      const T = await seedTestTenant(h, 'NCS');
      const check = (r: { headers: Record<string, string> }, what: string) => {
        expect(r.headers['cache-control'], what).toBe('no-store');
        expect(r.headers['pragma'], what).toBe('no-cache');
      };
      const loginRes = await h
        .http()
        .post(`${api}/auth/password/login`)
        .set(WEB)
        .send({ orgCode: T.code, identifier: T.adminEmail, password: DEMO_PASSWORD })
        .expect(200);
      check(loginRes, 'password login');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      check(await h.http().get(`${api}/auth/me`).set(admin.headers).expect(200), '/auth/me');
      check(await get(admin, '/users').expect(200), '/admin/users');
      check(await get(admin, '/users/export.csv').expect(200), 'CSV export');
      check(await get(admin, `/users/${randomUUID()}`).expect(404), '404 error');
      check(await h.http().get(`${api}/auth/me`).set(WEB).expect(401), '401 error');
      const m = await login(h, T.code);
      check(await h.http().get(`${api}/mobile/bootstrap`).set(m.headers).expect(200), '/mobile/bootstrap');
      check(
        await h.http().get(`${api}/mobile/sync/pull?dataset=customers`).set(m.headers).expect(200),
        '/mobile/sync/pull',
      );
      check(
        await h.http().post(`${api}/auth/refresh`).set(WEB).send({ refreshToken: admin.refreshToken }).expect(200),
        '/auth/refresh',
      );
    });
  });
});

describeDb('Auth rate limit: per IP + organization + identifier, with a per-IP ceiling', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ AUTH_RATE_LIMIT_MAX: '3', AUTH_IP_RATE_LIMIT_MAX: '8' });
  });
  afterAll(async () => {
    await h.close();
    // later files get the test defaults back (process.env is shared)
    Object.assign(process.env, { AUTH_RATE_LIMIT_MAX: '100000', AUTH_IP_RATE_LIMIT_MAX: '100000' });
  });

  it('one identifier is limited without blocking other people on the same IP; the IP ceiling still applies', async () => {
    const T = await seedTestTenant(h, 'RTL');
    const attempt = (identifier: string) =>
      h
        .http()
        .post(`${api}/auth/password/login`)
        .set(WEB)
        .send({ orgCode: T.code, identifier, password: 'Wrong@1234' });
    for (let i = 0; i < 3; i++) expect((await attempt('ghost-a@x.local')).status).toBe(401);
    expect((await attempt('ghost-a@x.local')).status).toBe(429);
    expect((await attempt('GHOST-A@x.local ')).status).toBe(429); // normalized: same person
    // another person behind the same IP is not blocked
    for (let i = 0; i < 3; i++) expect((await attempt('ghost-b@x.local')).status).toBe(401);
    // 8 attempts from this IP so far (counted per IP even when refused per identifier) → ceiling reached
    const r = await attempt('ghost-c@x.local');
    expect(r.status).toBe(429);
    expect(r.headers['cache-control']).toBe('no-store');
  });
});
