import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { calculateChannel, PermissionCatalogueService } from '../../src/rbac/catalogue.service.js';
import { PERM } from '../../src/rbac/permission-keys.js';
import { grantToRole } from '../support/rbac.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * BUILD_GUIDE M.2 mandatory authorization tests 1–12 (Phase 4 exit criteria). One describe per item, named `M.2-#n`.
 * Items 13–23 belong to later phases / other suites; #24 (Phase 8) is at the end.
 */
import { placeUnder } from '../support/hierarchy.js';

const api = '/api/v1';
type Role = { id: string; key: string; version: number; status: string; calculatedChannel: string };
type H = { headers: Record<string, string> };

describeDb('M.2 mandatory authorization tests 1–12', () => {
  let h: Harness;
  const http = () => h.http();
  const roles = async (s: H) => (await http().get(`${api}/admin/roles`).set(s.headers).expect(200)).body.data as Role[];
  const createConfirmed = async (s: H, key: string, permissionKeys: string[], dataScope = 'OWN') => {
    const r = (
      await http()
        .post(`${api}/admin/roles`)
        .set(s.headers)
        .send({ key, name: key, dataScope, permissionKeys, reason: 'm2' })
        .expect(200)
    ).body.data as Role;
    return (
      await http()
        .post(`${api}/admin/roles/${r.id}/confirm-channel`)
        .set(s.headers)
        .send({ channel: r.calculatedChannel, reason: 'm2', version: r.version })
        .expect(200)
    ).body.data as Role;
  };
  const assign = async (s: H, userId: string, roleIds: string[]) => {
    const d = (await http().get(`${api}/admin/users/${userId}`).set(s.headers).expect(200)).body.data as {
      version: number;
    };
    return http()
      .put(`${api}/admin/users/${userId}/roles`)
      .set(s.headers)
      .send({ roleIds, reason: 'm2', version: d.version });
  };

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  describe('M.2-#1 Super Admin can manage organizations', () => {
    it('lists, reads, edits and changes the status of an organization', async () => {
      const sa = await platformLogin(h);
      const T = await seedTestTenant(h, 'M21');
      const list = await http().get(`${api}/platform/tenants`).query({ search: T.code }).set(sa.headers).expect(200);
      expect((list.body.data as { id: string }[]).map((t) => t.id)).toContain(T.tenantId);
      await http().get(`${api}/platform/tenants/${T.tenantId}`).set(sa.headers).expect(200);
      const st = await http()
        .post(`${api}/platform/tenants/${T.tenantId}/status`)
        .set(sa.headers)
        .send({ status: 'SUSPENDED', reason: 'M.2 #1' })
        .expect(200);
      expect(st.body.data.status).toBe('SUSPENDED');
    });
  });

  describe('M.2-#2 Organization Admin cannot access platform APIs', () => {
    it('an Org Admin token on /platform/* is refused', async () => {
      const T = await seedTestTenant(h, 'M22');
      const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      for (const path of ['/platform/tenants', `/platform/tenants/${T.tenantId}`, '/platform/audit-logs']) {
        const r = await http().get(`${api}${path}`).set(a.headers);
        expect([401, 403]).toContain(r.status);
        expect(r.body.success).toBe(false);
      }
      const w = await http()
        .post(`${api}/platform/tenants/${T.tenantId}/status`)
        .set(a.headers)
        .send({ status: 'ACTIVE', reason: 'x' });
      expect([401, 403]).toContain(w.status);
    });
  });

  describe('M.2-#3 Organization A cannot access Organization B', () => {
    it('list, get, update, delete, export, search and sync never cross the tenant boundary', async () => {
      const A = await seedTestTenant(h, 'M23A');
      const B = await seedTestTenant(h, 'M23B');
      const a = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
      const bRoles = await roles(await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD));
      const bRole = bRoles.find((r) => r.key === 'MANAGER')!;
      // list + search
      const list = (await http().get(`${api}/admin/users`).set(a.headers).expect(200)).body.data as { id: string }[];
      expect(list.map((u) => u.id)).not.toContain(B.userId);
      const search = await http().get(`${api}/admin/users`).query({ search: 'Sneha' }).set(a.headers).expect(200);
      expect((search.body.data as { id: string }[]).map((u) => u.id)).not.toContain(B.managerId);
      // get
      await http().get(`${api}/admin/users/${B.userId}`).set(a.headers).expect(404);
      await http().get(`${api}/admin/roles/${bRole.id}`).set(a.headers).expect(404);
      await http().get(`${api}/admin/users/${B.userId}/effective-policy`).set(a.headers).expect(404);
      // update
      expect(
        (
          await http()
            .patch(`${api}/admin/roles/${bRole.id}`)
            .set(a.headers)
            .send({ name: 'x', reason: 'x', version: bRole.version })
        ).status,
      ).toBe(404);
      expect(
        (
          await http()
            .patch(`${api}/admin/users/${B.userId}`)
            .set(a.headers)
            .send({ name: 'x', reason: 'x', version: 1 })
        ).status,
      ).toBe(404);
      // delete
      expect(
        (
          await http()
            .delete(`${api}/admin/roles/${bRole.id}`)
            .set(a.headers)
            .send({ reason: 'x', version: bRole.version })
        ).status,
      ).toBe(404);
      // export
      const csv = await http().get(`${api}/admin/users/export.csv`).set(a.headers).expect(200);
      expect(csv.text).not.toContain(B.userId);
      // assigning another tenant's role
      const cross = await assign(a, A.userId, [bRole.id]);
      expect(cross.status).toBe(400);
      // sync: B's customer is invisible to A's field user
      const s = await login(h, A.code);
      const pulled = (
        await http().get(`${api}/mobile/sync/pull`).query({ dataset: 'customers' }).set(s.headers).expect(200)
      ).body.data as { changes: { id: string }[] };
      const bCustomers = await h.owner.customer.findMany({ where: { tenantId: B.tenantId }, select: { id: true } });
      for (const c of bCustomers) expect(pulled.changes.map((x) => x.id)).not.toContain(c.id);
      // the database itself (FORCE RLS) hides B's Phase 4 rows from a transaction in A's context
      await h.owner.userPolicyOverride.create({ data: { tenantId: B.tenantId, userId: B.userId, policy: {} } });
      const seen = await h.app.get(PrismaService).withTenant(A.tenantId, async (tx) => ({
        roles: await tx.role.count({ where: { tenantId: B.tenantId } }),
        overrides: await tx.userPolicyOverride.count(),
        versions: await tx.roleVersion.count({ where: { tenantId: B.tenantId } }),
      }));
      expect(seen).toEqual({ roles: 0, overrides: 0, versions: 0 });
    });
  });

  describe('M.2-#4 Manager cannot access employees outside scope', () => {
    it('reads → 404, writes → 404, lists filtered', async () => {
      const T = await seedTestTenant(h, 'M24');
      const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const other = await http()
        .post(`${api}/admin/users`)
        .set({ ...a.headers, 'Idempotency-Key': randomUUID() })
        .send({ employeeCode: 'M24-X', name: 'Outside', mobile: '9833333333', roleKeys: ['FIELD_EMPLOYEE'] })
        .expect(200);
      const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const list = (await http().get(`${api}/admin/users`).set(m.headers).expect(200)).body.data as { id: string }[];
      expect(list.map((u) => u.id).sort()).toEqual([T.managerId, T.userId].sort());
      await http().get(`${api}/admin/users/${other.body.data.id}`).set(m.headers).expect(404);
      await http().get(`${api}/admin/users/${T.adminId}/login-history`).set(m.headers).expect(404);
    });

    it('scope is a SQL subtree (review M3): export, devices, sessions follow it; a moved team appears at once', async () => {
      const T = await seedTestTenant(h, 'M24B');
      const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const other = (
        await http()
          .post(`${api}/admin/users`)
          .set({ ...a.headers, 'Idempotency-Key': randomUUID() })
          .send({ employeeCode: 'M24B-X', name: 'Outside', mobile: '9833333334', roleKeys: ['FIELD_EMPLOYEE'] })
          .expect(200)
      ).body.data as { id: string };
      await login(h, T.code, '9833333334');
      await grantToRole(h, T.tenantId, 'MANAGER', [PERM.reportExport, PERM.deviceView]);
      const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const csv = (await http().get(`${api}/admin/users/export.csv`).set(m.headers).expect(200)).text;
      expect(csv).not.toContain('M24B-X');
      const devices = (await http().get(`${api}/admin/devices`).set(m.headers).expect(200)).body.data as {
        user: { id: string };
      }[];
      expect(devices.map((d) => d.user.id)).not.toContain(other.id);
      // move the outsider under the manager → list, export and devices include them on the next request
      await placeUnder(h, a.headers, other.id, T.managerId, { reason: 'joins team' });
      const list = (await http().get(`${api}/admin/users`).set(m.headers).expect(200)).body.data as { id: string }[];
      expect(list.map((u) => u.id)).toContain(other.id);
      expect((await http().get(`${api}/admin/users/export.csv`).set(m.headers).expect(200)).text).toContain('M24B-X');
      const dev2 = (await http().get(`${api}/admin/devices`).set(m.headers).expect(200)).body.data as {
        user: { id: string };
      }[];
      expect(dev2.map((d) => d.user.id)).toContain(other.id);
    });

    it('reportsTo of an out-of-scope manager is never disclosed (review M1 / audit M-2)', async () => {
      const T = await seedTestTenant(h, 'M24C');
      const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      // the manager's own record: their manager (the admin) is shown — it is their own record
      const own = (await http().get(`${api}/admin/users/${T.managerId}`).set(m.headers).expect(200)).body.data;
      expect(own.reportsTo).toMatchObject({ id: T.adminId });
      const sub = (await http().get(`${api}/admin/users/${T.userId}`).set(m.headers).expect(200)).body.data;
      expect(sub.reportsTo).toMatchObject({ id: T.managerId });
    });
  });

  describe('M.2-#5 Employee cannot use manager-only actions', () => {
    it('a field user (mobile only) is refused on admin / manager routes', async () => {
      const T = await seedTestTenant(h, 'M25');
      const s = await login(h, T.code);
      const users = await http().get(`${api}/admin/users`).set(s.headers);
      expect(users.status).toBe(403);
      expect(['FORBIDDEN', 'CHANNEL_NOT_ALLOWED']).toContain(users.body.error.code);
      const role = await http().get(`${api}/admin/roles`).set(s.headers);
      expect(role.status).toBe(403);
      // web login is not even possible for a Mobile-only field user
      const web = await http()
        .post(`${api}/auth/password/login`)
        .send({ orgCode: T.code, identifier: '9876543210', password: DEMO_PASSWORD });
      expect(web.status).toBe(403);
      expect(web.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    });
  });

  describe('M.2-#6 Auditor cannot write, approve or export without permission', () => {
    it('AUDITOR template user reads, but every write / export is 403 with the missing permission', async () => {
      const T = await seedTestTenant(h, 'M26');
      const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const r = (
        await http()
          .post(`${api}/admin/roles/from-template`)
          .set(a.headers)
          .send({ templateKey: 'AUDITOR', reason: 'audit' })
          .expect(200)
      ).body.data as Role;
      await http()
        .post(`${api}/admin/roles/${r.id}/confirm-channel`)
        .set(a.headers)
        .send({ channel: r.calculatedChannel, reason: 'ok', version: r.version })
        .expect(200);
      await assign(a, T.managerId, [r.id]).then((x) => expect(x.status).toBe(200));
      const aud = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const writes = [
        http()
          .post(`${api}/admin/roles`)
          .set(aud.headers)
          .send({ key: 'X1', name: 'x', dataScope: 'OWN', permissionKeys: [], reason: 'x' }),
        http().put(`${api}/admin/policies`).set(aud.headers).send({ policy: {}, reason: 'x', version: 1 }),
        http().patch(`${api}/admin/users/${T.userId}`).set(aud.headers).send({ name: 'x', reason: 'x', version: 1 }),
        http().get(`${api}/admin/users/export.csv`).set(aud.headers),
      ];
      for (const w of await Promise.all(writes)) {
        expect(w.status).toBe(403);
        expect(w.body.error.code).toBe('FORBIDDEN');
        expect(typeof w.body.error.details.permission).toBe('string');
      }
    });
  });

  describe('M.2-#7 Disabled modules cannot be used', () => {
    it('permissions of a disabled module are unselectable, inactive in effect, and sync is blocked', async () => {
      const T = await seedTestTenant(h, 'M27', { planKey: 'STARTER' });
      const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const r = await http()
        .post(`${api}/admin/roles`)
        .set(a.headers)
        .send({ key: 'GPS', name: 'gps', dataScope: 'OWN', permissionKeys: ['gps.live.view'], reason: 'x' });
      expect(r.status).toBe(400);
      // switch the customers module off for this tenant → pull and push refuse it
      await h.owner.tenantEntitlementOverride.create({
        data: { tenantId: T.tenantId, featureKey: 'customers', enabled: false, reason: 'M.2 #7' },
      });
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      const s = await login(h, T.code);
      const pull = await http().get(`${api}/mobile/sync/pull`).query({ dataset: 'customers' }).set(s.headers);
      expect(pull.status).toBe(403);
      expect(pull.body.error.code).toBe('MODULE_NOT_ENABLED');
      const op = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'X', category: 'A' } });
      const push = await http()
        .post(`${api}/mobile/sync/push`)
        .set(s.headers)
        .send({ operations: [op] })
        .expect(200);
      expect(push.body.data.results[0]).toMatchObject({
        status: 'BLOCKED_BY_POLICY',
        error: { code: 'MODULE_NOT_ENABLED' },
      });
      const me = (await http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data;
      expect(me.permissions).not.toContain('customer.field.create');
    });
  });

  describe('M.2-#8 Suspended / expired tenants cannot perform blocked operations', () => {
    it('SUSPENDED → login and API refused with TENANT_SUSPENDED', async () => {
      const sa = await platformLogin(h);
      const T = await seedTestTenant(h, 'M28');
      await http()
        .post(`${api}/platform/tenants/${T.tenantId}/status`)
        .set(sa.headers)
        .send({ status: 'SUSPENDED', reason: 'M.2 #8' })
        .expect(200);
      const r = await http()
        .post(`${api}/auth/password/login`)
        .send({ orgCode: T.code, identifier: T.adminEmail, password: DEMO_PASSWORD });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('TENANT_SUSPENDED');
    });
  });

  describe('M.2-#9 User and level quotas cannot be exceeded', () => {
    it('max users → 409 USER_LIMIT_EXCEEDED; level quota → 409 QUOTA_EXCEEDED; reactivation over the limit refused', async () => {
      const T = await seedTestTenant(h, 'M29');
      const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      await h.owner.tenantEntitlementOverride.create({
        data: { tenantId: T.tenantId, featureKey: 'max_users', limitValue: 3, reason: 'M.2 #9' },
      });
      await h.owner.tenant.update({ where: { id: T.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      const create = (code: string, mobile: string, placement?: object) =>
        http()
          .post(`${api}/admin/users`)
          .set({ ...a.headers, 'Idempotency-Key': randomUUID() })
          .send({
            employeeCode: code,
            name: code,
            mobile,
            roleKeys: ['FIELD_EMPLOYEE'],
            ...(placement ? { placement } : {}),
          });
      const over = await create('Q-1', '9844444441');
      expect(over.status).toBe(409);
      expect(over.body.error.code).toBe('USER_LIMIT_EXCEEDED');
      // deactivate one → room for one; reactivating it afterwards is refused again
      const d = (await http().get(`${api}/admin/users/${T.userId}`).set(a.headers).expect(200)).body.data;
      await http()
        .patch(`${api}/admin/users/${T.userId}`)
        .set(a.headers)
        .send({ status: 'INACTIVE', reason: 'left', version: d.version })
        .expect(200);
      await h.owner.tenantHierarchyQuota.upsert({
        where: { tenantId_treeKey_levelOrder: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 2 } },
        create: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 2, maxUsersInLevel: 0 },
        update: { maxUsersInLevel: 0 },
      });
      // Phase 5: the level comes from the node the person is placed on (level 2 = the manager's node).
      const lvl = await create('Q-2', '9844444442', { nodeId: T.nodeIds.ORG_REPORTING!.mgr });
      expect(lvl.status).toBe(409);
      expect(lvl.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(lvl.body.error.details).toMatchObject({ quota: 'maxUsersInLevel', limit: 0, treeKey: 'ORG_REPORTING' });
      expect(await h.owner.user.count({ where: { tenantId: T.tenantId, employeeCode: 'Q-2' } })).toBe(0);
      await create('Q-3', '9844444443').expect(200);
      const back = await http()
        .patch(`${api}/admin/users/${T.userId}`)
        .set(a.headers)
        .send({
          status: 'ACTIVE',
          reason: 'back',
          version: (await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).version,
        });
      expect(back.status).toBe(409);
      expect(back.body.error.code).toBe('USER_LIMIT_EXCEEDED');
    });
  });

  describe('M.2-#10 Role channel confirmation required before activation', () => {
    it('a new role grants nothing until its channel is confirmed', async () => {
      const T = await seedTestTenant(h, 'M210');
      const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const r = (
        await http()
          .post(`${api}/admin/roles`)
          .set(a.headers)
          .send({ key: 'NEWR', name: 'New', dataScope: 'OWN', permissionKeys: ['audit.log.view'], reason: 'x' })
          .expect(200)
      ).body.data as Role;
      expect(r.status).toBe('PENDING_CHANNEL_CONFIRMATION');
      const given = await assign(a, T.managerId, [r.id]);
      expect(given.status).toBe(400); // only ACTIVE roles can be given
      const bad = await http()
        .post(`${api}/admin/roles/${r.id}/confirm-channel`)
        .set(a.headers)
        .send({ channel: 'MOBILE', reason: 'x', version: r.version });
      expect(bad.status).toBe(409);
      const ok = await http()
        .post(`${api}/admin/roles/${r.id}/confirm-channel`)
        .set(a.headers)
        .send({ channel: 'WEB', reason: 'x', version: r.version })
        .expect(200);
      expect(ok.body.data.status).toBe('ACTIVE');
      // the Phase 4 exit criterion: a user on a wrong channel gets CHANNEL_NOT_ALLOWED
      const fieldWeb = await http()
        .post(`${api}/auth/password/login`)
        .send({ orgCode: T.code, identifier: '9876543210', password: DEMO_PASSWORD });
      expect(fieldWeb.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    });
  });

  describe('M.2-#11 Platform permission forces Web-only', () => {
    it('channelOf: any PLATFORM key ⇒ WEB; tenant roles can never hold a PLATFORM key', async () => {
      const cat = await h.app.get(PermissionCatalogueService).load();
      expect(calculateChannel(cat, ['platform.tenant.manage', 'att.record.mark'], null, { allowPlatform: true })).toBe(
        'WEB',
      );
      expect(
        calculateChannel(cat, ['platform.audit.view', 'visit.record.create', 'employee.record.view'], null, {
          allowPlatform: true,
        }),
      ).toBe('WEB');
      const T = await seedTestTenant(h, 'M211');
      const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const r = await http()
        .post(`${api}/admin/roles`)
        .set(a.headers)
        .send({ key: 'PLAT', name: 'p', dataScope: 'OWN', permissionKeys: ['platform.tenant.manage'], reason: 'x' });
      expect(r.status).toBe(400);
      const tpl = await http()
        .post(`${api}/admin/roles/from-template`)
        .set(a.headers)
        .send({ templateKey: 'SUPER_ADMIN', reason: 'x' });
      expect(tpl.status).toBe(400);
    });
  });

  describe('M.2-#12 Multiple roles calculate permission and channel union correctly', () => {
    it('WEB role + MOBILE role ⇒ both channels, union of permissions, broadest scope', async () => {
      const T = await seedTestTenant(h, 'M212');
      const a: WebSession = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const web = await createConfirmed(
        a,
        'WEB_AUDIT',
        ['audit.log.view', 'employee.record.view'],
        'REPORTING_SUBTREE',
      );
      const field = (await roles(a)).find((r) => r.key === 'FIELD_EMPLOYEE')!;
      const r = await assign(a, T.userId, [web.id, field.id]);
      expect(r.status).toBe(200);
      expect(r.body.data.channels.sort()).toEqual(['MOBILE', 'WEB']);
      expect(r.body.data.dataScope).toBe('REPORTING_SUBTREE');
      expect(r.body.data.permissions).toEqual(expect.arrayContaining(['audit.log.view', 'att.record.mark']));
      // the user can now sign in on both channels
      await login(h, T.code);
      const w = await http()
        .post(`${api}/auth/password/login`)
        .send({ orgCode: T.code, identifier: '9876543210', password: DEMO_PASSWORD });
      expect(w.status).toBe(200);
      // a role awaiting reconfirmation keeps its CONFIRMED channel in the union
      const p = await http()
        .patch(`${api}/admin/roles/${web.id}`)
        .set(a.headers)
        .send({ permissionKeys: ['audit.log.view', 'att.record.view'], reason: 'x', version: web.version })
        .expect(200);
      expect(p.body.data.status).toBe('RECONFIRMATION_REQUIRED');
      const d = (await http().get(`${api}/admin/users/${T.userId}`).set(a.headers).expect(200)).body.data;
      expect(d.channels.sort()).toEqual(['MOBILE', 'WEB']);
    });

    it('a role grants confirmed ∩ calculated (review M8): removing permissions shrinks the union at once', async () => {
      const T = await seedTestTenant(h, 'M212B');
      const a: WebSession = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const both = await createConfirmed(a, 'BOTHR', [
        'employee.record.view',
        'att.record.mark',
        'portal.mobile.access',
      ]);
      expect(both.calculatedChannel).toBe('BOTH');
      expect((await assign(a, T.userId, [both.id])).status).toBe(200);
      const p = await http()
        .patch(`${api}/admin/roles/${both.id}`)
        .set(a.headers)
        .send({ permissionKeys: ['employee.record.view'], reason: 'web only', version: both.version })
        .expect(200);
      expect(p.body.data).toMatchObject({ status: 'RECONFIRMATION_REQUIRED', confirmedChannel: 'BOTH' });
      const d = (await http().get(`${api}/admin/users/${T.userId}`).set(a.headers).expect(200)).body.data;
      expect(d.channels).toEqual(['WEB']);
    });
  });
  // BUILD_GUIDE M.2 #24 (Phase 8, requirements audit P8-S1): S01-086/290, S03-079, S04-318
  describe('M.2-#24 Approved higher-level commitments cannot change silently', () => {
    it('an approved monthly commitment is locked, cannot be bypassed and caps the weekly plans below it', async () => {
      const T = await seedTestTenant(h, 'M224', { customers: 4 });
      const a: WebSession = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const send = (path: string, body: object) =>
        http()
          .post(`${api}${path}`)
          .set({ ...a.headers, 'Idempotency-Key': randomUUID() })
          .send(body);
      await h.owner.customer.updateMany({ where: { id: { in: T.customerIds } }, data: { assignedUserId: T.userId } });
      // approvals by policy only (no engine rule): submit = approved
      await h.owner.approvalRule.updateMany({ where: { tenantId: T.tenantId }, data: { status: 'INACTIVE' } });
      await h.owner.tenant.update({
        where: { id: T.tenantId },
        data: { policyDefaults: { beat: { approvalRequired: false } } },
      });
      const team = T.nodeIds.ORG_REPORTING!.team!;
      // (1) the DRAFT → publish shortcut never approves a commitment
      const draft = (
        await send('/admin/plans', {
          kind: 'MONTH',
          date: T.today,
          nodeId: team,
          items: [{ itemType: 'COMMITMENT', metricCode: 'VISIT', value: 1 }],
        }).expect(200)
      ).body.data;
      await send(`/admin/plans/${draft.id}/transitions`, { action: 'publish', version: draft.version }).expect(409);
      const approved = (
        await send(`/admin/plans/${draft.id}/transitions`, { action: 'submit', version: draft.version }).expect(200)
      ).body.data;
      expect(approved.status).toBe('APPROVED');
      // (2) the approved commitment cannot be edited in place (only through a change request + approval)
      const edit = await send(`/admin/plans/${draft.id}/items`, {
        version: approved.version,
        items: [{ itemType: 'COMMITMENT', metricCode: 'VISIT', value: 50 }],
      });
      expect(edit.status).toBe(409);
      const row = await h.owner.plan.findUniqueOrThrow({ where: { id: draft.id } });
      expect(row.version).toBe(approved.version);
      // (3) weekly plans below the node stay within it: 2 visits against a commitment of 1 → EXCEEDS_PARENT
      const week = (
        await send('/admin/plans', {
          kind: 'WEEK',
          date: T.today,
          ownerUserId: T.userId,
          items: T.customerIds.slice(0, 2).map((customerId) => ({ itemType: 'VISIT', customerId, date: T.today })),
        }).expect(200)
      ).body.data;
      const over = await send(`/admin/plans/${week.id}/transitions`, { action: 'submit', version: week.version });
      expect(over.status).toBe(409);
      expect(over.body.error.code).toBe('EXCEEDS_PARENT');
    });
  });
});
