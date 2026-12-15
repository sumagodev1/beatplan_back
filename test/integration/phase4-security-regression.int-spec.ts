import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { DisclosureService, DISCLOSURE_VERSION_KEY } from '../../src/rbac/disclosure.service.js';
import { keepRoleManagers } from '../../src/rbac/role-managers.js';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

/**
 * Permanent regression tests for the Phase 4 security audit (H-1, H-2, M-1, M-2, L-1, L-2, L-4, L-6, L-7, L-8) and the
 * code review (H1, H3, M1, M8, M10, M12, M16, L2) — ported from the auditor's attack specs (A1–A8, B1) with the
 * expected (fixed) outcomes asserted.
 */
const api = '/api/v1';
type S = { headers: Record<string, string> };
type Role = { id: string; key: string; version: number; status: string; calculatedChannel: string };

describeDb('Phase 4 security regression (audit attacks A1–A8, B1 + review fixes)', () => {
  let h: Harness;
  const http = () => h.http();
  const roles = async (s: S) => (await http().get(`${api}/admin/roles`).set(s.headers).expect(200)).body.data as Role[];
  const detail = (s: S, id: string) => http().get(`${api}/admin/users/${id}`).set(s.headers);
  const version = async (s: S, id: string) =>
    ((await detail(s, id).expect(200)).body.data as { version: number }).version;
  const createConfirmed = async (s: S, key: string, permissionKeys: string[], dataScope = 'OWN') => {
    const r = (
      await http()
        .post(`${api}/admin/roles`)
        .set(s.headers)
        .send({ key, name: key, dataScope, permissionKeys, reason: 'audit' })
        .expect(200)
    ).body.data as Role;
    return (
      await http()
        .post(`${api}/admin/roles/${r.id}/confirm-channel`)
        .set(s.headers)
        .send({ channel: r.calculatedChannel, reason: 'audit', version: r.version })
        .expect(200)
    ).body.data as Role;
  };
  const setRoles = async (s: S, userId: string, roleIds: string[], v?: number) =>
    http()
      .put(`${api}/admin/users/${userId}/roles`)
      .set(s.headers)
      .send({ roleIds, reason: 'audit', version: v ?? (await version(s, userId)) });

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  describe('H-1 / H3 scope escalation through role assignment', () => {
    it('A1: a REPORTING_SUBTREE manager cannot change own roles nor give an ORG-scope role to a subordinate', async () => {
      const T = await seedTestTenant(h, 'AUA');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      await grantToRole(h, T.tenantId, 'MANAGER', ['employee.record.edit', 'role.record.view']);
      const wide = await createConfirmed(admin, 'WIDE', ['employee.record.view'], 'ORG');
      const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      expect((await detail(mgr, T.adminId)).status).toBe(404);
      const managerRole = (await roles(mgr)).find((x) => x.key === 'MANAGER')!;
      const self = await setRoles(mgr, T.managerId, [managerRole.id, wide.id]);
      expect(self.status).toBe(403);
      expect(self.body.error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'OWN_ROLES' } });
      const sub = await setRoles(mgr, T.userId, [wide.id]);
      expect(sub.status).toBe(403);
      expect(sub.body.error).toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'SCOPE_ESCALATION', dataScope: 'ORG' },
      });
      expect((await detail(mgr, T.adminId)).status).toBe(404); // still out of scope
      const me = await detail(mgr, T.managerId).expect(200);
      expect(me.body.data.dataScope).toBe('REPORTING_SUBTREE');
    });

    it('A8: creating a user with an ORG-scope role by a REPORTING_SUBTREE manager → 403 SCOPE_ESCALATION', async () => {
      const T = await seedTestTenant(h, 'AUI');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      await grantToRole(h, T.tenantId, 'MANAGER', ['employee.record.create', 'role.record.view']);
      await createConfirmed(admin, 'WIDE2', ['employee.record.view'], 'ORG');
      const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const r = await http()
        .post(`${api}/admin/users`)
        .set(mgr.headers)
        .send({ employeeCode: 'X-1', name: 'Sock', mobile: '9811112222', roleKeys: ['WIDE2'] });
      expect(r.status).toBe(403);
      expect(r.body.error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'SCOPE_ESCALATION' } });
    });
  });

  describe('H-2 target-subset rule + LAST_ROLE_MANAGER', () => {
    it('B1: an HR role without role.record.manage can neither demote nor deactivate the Org Admin', async () => {
      const T = await seedTestTenant(h, 'AUJ');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const hr = await createConfirmed(
        admin,
        'HR',
        ['employee.record.view', 'employee.record.edit', 'employee.record.deactivate', 'role.record.view'],
        'ORG',
      );
      await setRoles(admin, T.managerId, [hr.id]).then((r) => expect(r.status).toBe(200));
      const hrS = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const demote = await setRoles(hrS, T.adminId, [hr.id]);
      expect(demote.status).toBe(403);
      expect(demote.body.error.code).toBe('FORBIDDEN');
      expect(typeof demote.body.error.details.permission).toBe('string');
      const deact = await http()
        .patch(`${api}/admin/users/${T.adminId}`)
        .set(hrS.headers)
        .send({
          status: 'INACTIVE',
          reason: 'x',
          version: (await h.owner.user.findUniqueOrThrow({ where: { id: T.adminId } })).version,
        });
      expect(deact.status).toBe(403);
      // the Org Admin still manages roles
      await http().get(`${api}/admin/roles`).set(admin.headers).expect(200);
      // target subset: the field user holds keys HR lacks (attendance, visits …) → refused, details.permission
      const field = await http()
        .patch(`${api}/admin/users/${T.userId}`)
        .set(hrS.headers)
        .send({
          name: 'Renamed',
          reason: 'x',
          version: (await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).version,
        });
      expect(field.status).toBe(403);
      expect(typeof field.body.error.details.permission).toBe('string');
    });

    it('the shared guard refuses a change that leaves nobody able to manage roles (409 LAST_ROLE_MANAGER)', async () => {
      const T = await seedTestTenant(h, 'LRM');
      const prisma = h.app.get(PrismaService);
      // Defence in depth: the API already refuses this path for non-managers (403), so drive the guard directly.
      const err = await prisma
        .withTenant(T.tenantId, (tx) =>
          keepRoleManagers(tx, T.userId, () =>
            tx.user.update({ where: { id: T.adminId }, data: { status: 'INACTIVE' } }),
          ),
        )
        .catch((e: { code?: string; details?: unknown }) => e);
      expect(err).toMatchObject({ code: 'CONFLICT', details: { reason: 'LAST_ROLE_MANAGER' } });
      expect((await h.owner.user.findUniqueOrThrow({ where: { id: T.adminId } })).status).toBe('ACTIVE');
    });
  });

  describe('M-1 / H1 self-lockout through role edit / deactivate', () => {
    it('A3: removing role.record.manage from the own (system) role → 409 SELF_LOCKOUT, nothing changes', async () => {
      const T = await seedTestTenant(h, 'AUC');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const id = (await roles(admin)).find((x) => x.key === 'ORG_ADMIN')!.id;
      const oa = (await http().get(`${api}/admin/roles/${id}`).set(admin.headers).expect(200)).body.data as Role & {
        permissionKeys: string[];
      };
      const r = await http()
        .patch(`${api}/admin/roles/${oa.id}`)
        .set(admin.headers)
        .send({
          permissionKeys: oa.permissionKeys.filter((k) => k !== 'role.record.manage'),
          reason: 'oops',
          version: oa.version,
        });
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'SELF_LOCKOUT' } });
      const after = (await http().get(`${api}/admin/roles/${oa.id}`).set(admin.headers).expect(200)).body.data;
      expect(after.version).toBe(oa.version);
      expect(after.permissionKeys).toContain('role.record.manage');
    });

    it('A4: deactivating the own last managing role with reassignment to a weaker role → 409 SELF_LOCKOUT', async () => {
      const T = await seedTestTenant(h, 'AUD');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const adm2 = await createConfirmed(
        admin,
        'ADM2',
        ['role.record.view', 'role.record.manage', 'employee.record.view', 'employee.record.edit'],
        'ORG',
      );
      const weak = await createConfirmed(admin, 'WEAK', ['employee.record.view'], 'ORG');
      await setRoles(admin, T.adminId, [adm2.id]).then((r) => expect(r.status).toBe(200));
      const admin2 = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const cur = (await http().get(`${api}/admin/roles/${adm2.id}`).set(admin2.headers).expect(200)).body.data;
      const r = await http()
        .post(`${api}/admin/roles/${adm2.id}/deactivate`)
        .set(admin2.headers)
        .send({ reason: 'x', version: cur.version, reassignToRoleId: weak.id });
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'SELF_LOCKOUT' } });
      // own role set: removing the last managing role is the same guard
      const own = await setRoles(admin2, T.adminId, [weak.id]);
      expect(own.status).toBe(409);
      expect(own.body.error.details.reason).toBe('SELF_LOCKOUT');
    });
  });

  describe('M-2 / M1 reporting line scope (Phase 5: on the tree)', () => {
    it('A2: unknown and out-of-scope nodes answer the same 404; reportsToUserId is read-only for everyone', async () => {
      const T = await seedTestTenant(h, 'AUB');
      await grantToRole(h, T.tenantId, 'MANAGER', ['employee.record.edit', 'hierarchy.assignment.manage']);
      const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
      const transfer = (toNodeId: string) =>
        http()
          .post(`${api}/admin/hierarchy/users/${T.userId}/transfer`)
          .set({ ...mgr.headers, 'Idempotency-Key': randomUUID() })
          .send({ treeKey: 'ORG_REPORTING', toNodeId, reason: 'x' });
      const random = await transfer(randomUUID());
      const real = await transfer(T.nodeIds.ORG_REPORTING!.root!); // the admin's node, above the manager
      expect(random.status).toBe(404);
      expect(real.status).toBe(404);
      expect(real.body.error).toEqual(random.body.error);
      const ro1 = await http()
        .patch(`${api}/admin/users/${T.userId}`)
        .set(mgr.headers)
        .send({ reportsToUserId: randomUUID(), reason: 'x', version: 1 });
      const ro2 = await http()
        .patch(`${api}/admin/users/${T.userId}`)
        .set(mgr.headers)
        .send({ reportsToUserId: T.adminId, reason: 'x', version: 1 });
      expect(ro1.status).toBe(400);
      expect(ro2.body.error).toEqual(ro1.body.error);
      await detail(mgr, T.userId).expect(200); // still in the manager's team
    });

    it('a non-ACTIVE person cannot be placed; a cycle is a standard issues list (L2)', async () => {
      const T = await seedTestTenant(h, 'RPT');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      await h.owner.user.update({ where: { id: T.managerId }, data: { status: 'INACTIVE' } });
      const r = await http()
        .post(`${api}/admin/hierarchy/users/${T.managerId}/transfer`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ treeKey: 'ORG_REPORTING', toNodeId: T.nodeIds.ORG_REPORTING!.team, reason: 'x' });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('INVALID_TRANSITION');
      await h.owner.user.update({ where: { id: T.managerId }, data: { status: 'ACTIVE' } });
      const root = T.nodeIds.ORG_REPORTING!.root!;
      const v = (await http().get(`${api}/admin/hierarchy/nodes/${root}`).set(admin.headers).expect(200)).body.data
        .version as number;
      const cyc = await http()
        .post(`${api}/admin/hierarchy/nodes/${root}/move`)
        .set(admin.headers)
        .send({ newParentId: T.nodeIds.ORG_REPORTING!.team, reason: 'x', version: v });
      expect(cyc.status).toBe(400);
      expect(cyc.body.error.details).toEqual([{ path: 'newParentId', message: 'CYCLE', reason: 'CYCLE' }]);
    });
  });

  it('A5: ids of another organization never resolve (roles, overrides, history, effective policy, sessions)', async () => {
    const A = await seedTestTenant(h, 'AUE');
    const B = await seedTestTenant(h, 'AUF');
    const a = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const b = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    const bRole = (await roles(b)).find((x) => x.key === 'ORG_ADMIN')!;
    expect((await setRoles(a, A.userId, [bRole.id])).status).toBe(400);
    expect((await http().get(`${api}/admin/roles/${bRole.id}/policy-overrides`).set(a.headers)).status).toBe(404);
    const polPut = await http()
      .put(`${api}/admin/roles/${bRole.id}/policy-overrides`)
      .set(a.headers)
      .send({ policy: {}, reason: 'x', version: 0 });
    expect(polPut.status).toBe(404);
    expect((await http().get(`${api}/admin/roles/${bRole.id}/history`).set(a.headers)).status).toBe(404);
    expect((await http().get(`${api}/admin/users/${B.userId}/effective-policy`).set(a.headers)).status).toBe(404);
    expect((await http().get(`${api}/admin/users/${B.userId}/login-history`).set(a.headers)).status).toBe(404);
    const rp = await http()
      .patch(`${api}/admin/users/${A.userId}`)
      .set(a.headers)
      .send({ reportsToUserId: B.adminId, reason: 'x', version: 1 });
    expect(rp.status).toBe(400);
    const ses = await http().get(`${api}/admin/sessions?userId=${B.userId}`).set(a.headers).expect(200);
    expect(ses.body.data).toEqual([]);
  });

  it('A6 / L-1: EXITED cannot be reactivated through PATCH; a status change needs employee.record.deactivate', async () => {
    const T = await seedTestTenant(h, 'AUG');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    await h.owner.user.update({ where: { id: T.userId }, data: { status: 'EXITED' } });
    const r = await http()
      .patch(`${api}/admin/users/${T.userId}`)
      .set(admin.headers)
      .send({
        status: 'ACTIVE',
        reason: 'x',
        version: (await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).version,
      });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { from: 'EXITED' } });
    await grantToRole(h, T.tenantId, 'MANAGER', ['employee.record.edit']);
    await h.owner.user.update({ where: { id: T.userId }, data: { status: 'INACTIVE' } });
    const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
    const re = await http()
      .patch(`${api}/admin/users/${T.userId}`)
      .set(mgr.headers)
      .send({
        status: 'ACTIVE',
        reason: 'x',
        version: (await h.owner.user.findUniqueOrThrow({ where: { id: T.userId } })).version,
      });
    expect(re.status).toBe(403);
    expect(re.body.error.details.permission).toBe('employee.record.deactivate');
  });

  it('A7 / L-2: a BOTH-channel user without portal.mobile.access cannot bind a device or use /mobile/*', async () => {
    const T = await seedTestTenant(h, 'AUH');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const v = await createConfirmed(admin, 'VIEWER', ['customer.record.view'], 'ORG');
    expect(v.calculatedChannel).toBe('BOTH');
    await setRoles(admin, T.userId, [v.id]).then((r) => expect(r.status).toBe(200));
    const m = await login(h, T.code, '9876543210', false);
    const reg = await http()
      .post(`${api}/mobile/devices/register`)
      .set(m.headers)
      .send({ deviceId: m.deviceId, platform: 'android', model: 'Test' });
    expect(reg.status).toBe(403);
    expect(reg.body.error).toMatchObject({ code: 'FORBIDDEN', details: { permission: 'portal.mobile.access' } });
  });

  describe('M8 stale role channels after a plan change', () => {
    it('a module switched off recalculates the channel (RECONFIRMATION_REQUIRED) and closes the lost channel', async () => {
      const T = await seedTestTenant(h, 'STL');
      const sa = await platformLogin(h);
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const vis = await createConfirmed(admin, 'VIS', ['employee.record.view', 'visit.record.create'], 'OWN');
      expect(vis.calculatedChannel).toBe('BOTH');
      await setRoles(admin, T.userId, [vis.id]).then((r) => expect(r.status).toBe(200));
      const otp = (mobile: string) =>
        http().post(`${api}/auth/otp/request`).set(ANDROID()).send({ orgCode: T.code, mobile });
      await otp('9876543210').expect(200);
      await http()
        .post(`${api}/auth/otp/verify`)
        .set(ANDROID())
        .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' })
        .expect(200);
      await http()
        .put(`${api}/platform/tenants/${T.tenantId}/entitlements/overrides`)
        .set(sa.headers)
        .send({
          overrides: [{ featureKey: 'visits', enabled: false }],
          force: true,
          remediationPlan: 'Pause visits',
          reason: 'Pause visits',
        })
        .expect(200);
      const role = (await http().get(`${api}/admin/roles/${vis.id}`).set(admin.headers).expect(200)).body.data;
      expect(role).toMatchObject({
        status: 'RECONFIRMATION_REQUIRED',
        calculatedChannel: 'WEB',
        confirmedChannel: 'BOTH',
      });
      const u = (await detail(admin, T.userId).expect(200)).body.data;
      expect(u.channels).toEqual(['WEB']);
      await otp('9876543210');
      const denied = await http()
        .post(`${api}/auth/otp/verify`)
        .set(ANDROID())
        .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
      const hist = (await http().get(`${api}/admin/roles/${vis.id}/history`).set(admin.headers).expect(200)).body.data;
      expect((hist as { action: string }[]).map((x) => x.action)).toContain('channel_recalculated');
    });

    it('confirm-channel with a stale channel stores the recalculated one (no UI loop)', async () => {
      const T = await seedTestTenant(h, 'LOOP');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const r = (
        await http()
          .post(`${api}/admin/roles`)
          .set(admin.headers)
          .send({ key: 'L1', name: 'L1', dataScope: 'OWN', permissionKeys: ['employee.record.view'], reason: 'x' })
          .expect(200)
      ).body.data as Role;
      await h.owner.role.update({ where: { id: r.id }, data: { calculatedChannel: 'BOTH' } }); // stale copy
      const bad = await http()
        .post(`${api}/admin/roles/${r.id}/confirm-channel`)
        .set(admin.headers)
        .send({ channel: 'BOTH', reason: 'x', version: r.version });
      expect(bad.status).toBe(409);
      expect(bad.body.error.details).toMatchObject({ reason: 'CHANNEL_CHANGED', calculatedChannel: 'WEB' });
      const now = (await http().get(`${api}/admin/roles/${r.id}`).set(admin.headers).expect(200)).body.data;
      expect(now.calculatedChannel).toBe('WEB');
      await http()
        .post(`${api}/admin/roles/${r.id}/confirm-channel`)
        .set(admin.headers)
        .send({ channel: now.calculatedChannel, reason: 'x', version: now.version })
        .expect(200);
    });
  });

  it('M16: the organization policy has its own version (an unrelated role edit does not conflict)', async () => {
    const T = await seedTestTenant(h, 'PVR');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const org = (await http().get(`${api}/admin/policies`).set(admin.headers).expect(200)).body.data;
    await createConfirmed(admin, 'UNRELATED', ['employee.record.view']);
    const put = await http()
      .put(`${api}/admin/policies`)
      .set(admin.headers)
      .send({ policy: org.policy, reason: 'x', version: org.version });
    expect(put.status).toBe(200);
    expect(put.body.data.version).toBe(org.version + 1);
  });

  it('L-6: a policy manager cannot set a policy override on themselves', async () => {
    const T = await seedTestTenant(h, 'SOV');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const r = await http()
      .put(`${api}/admin/users/${T.adminId}/policy-overrides`)
      .set(admin.headers)
      .send({ policy: { device: { maxDevicesPerUser: 5 } }, reason: 'x', version: 0 });
    expect(r.status).toBe(403);
    expect(r.body.error.details.reason).toBe('SELF_OVERRIDE');
  });

  it('M10: the device limit honours an employee policy override', async () => {
    const T = await seedTestTenant(h, 'DLM');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    await http()
      .put(`${api}/admin/users/${T.userId}/policy-overrides`)
      .set(admin.headers)
      .send({ policy: { device: { maxDevicesPerUser: 1 } }, reason: 'one phone', version: 0 })
      .expect(200);
    await login(h, T.code);
    const second = await login(h, T.code, '9876543210', false);
    const r = await http()
      .post(`${api}/mobile/devices/register`)
      .set(second.headers)
      .send({ deviceId: second.deviceId, platform: 'android', model: 'Second' });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: 'DEVICE_LIMIT_REACHED', details: { maxDevices: 1, policyLimit: 1 } });
  });

  it('L-7: a new disclosure text version forces re-acceptance; a wrong version is refused', async () => {
    const T = await seedTestTenant(h, 'DSC');
    const disclosure = h.app.get(DisclosureService);
    try {
      const s = await login(h, T.code);
      await http()
        .post(`${api}/mobile/me/location-disclosure`)
        .set(s.headers)
        .send({ accepted: true, textVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION })
        .expect(200);
      expect(
        (await http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data.mustAcceptLocationDisclosure,
      ).toBe(false);
      await h.owner.platformSetting.upsert({
        where: { key: DISCLOSURE_VERSION_KEY },
        create: { key: DISCLOSURE_VERSION_KEY, value: 'v2' },
        update: { value: 'v2' },
      });
      disclosure.invalidate();
      expect(
        (await http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data.mustAcceptLocationDisclosure,
      ).toBe(true);
      const wrong = await http()
        .post(`${api}/mobile/me/location-disclosure`)
        .set(s.headers)
        .send({ accepted: true, textVersion: 'v1' });
      expect(wrong.status).toBe(400);
      await http()
        .post(`${api}/mobile/me/location-disclosure`)
        .set(s.headers)
        .send({ accepted: true, textVersion: 'v2' })
        .expect(200);
      expect(
        (await http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data.mustAcceptLocationDisclosure,
      ).toBe(false);
    } finally {
      // back to the seeded text version (other suites accept that one)
      await h.owner.platformSetting.update({
        where: { key: DISCLOSURE_VERSION_KEY },
        data: { value: DEFAULT_LOCATION_DISCLOSURE_VERSION },
      });
      disclosure.invalidate();
    }
  });

  it('L-8: the export audit never stores a phone number typed in the search', async () => {
    const T = await seedTestTenant(h, 'EXA');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    await http().get(`${api}/admin/users/export.csv`).query({ search: '9876543210' }).set(admin.headers).expect(200);
    const row = await h.owner.auditLog.findFirstOrThrow({
      where: { tenantId: T.tenantId, action: 'user.exported' },
      orderBy: { createdAt: 'desc' },
    });
    expect(JSON.stringify(row.metadata)).not.toContain('9876543210');
    expect(JSON.stringify(row.metadata)).toContain('********10');
  });

  it('M12 / L-4: rollback restores description, priority and overrides, writes history and revokes lost channels', async () => {
    const T = await seedTestTenant(h, 'RBK');
    const sa = await platformLogin(h);
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const all = await roles(admin);
    const mgrRole = all.find((x) => x.key === 'MANAGER')!;
    // a seeded tenant has no snapshot yet: an unrelated role rename stores the baseline version
    const fe = all.find((x) => x.key === 'FIELD_EMPLOYEE')!;
    await http()
      .patch(`${api}/admin/roles/${fe.id}`)
      .set(admin.headers)
      .send({ name: 'Field team', reason: 'baseline', version: fe.version })
      .expect(200);
    const base = (await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } })).configVersion;
    const mgrMobile = await login(h, T.code, '9876543211');
    // after the base version: description / priority / override change + the role loses its mobile permissions
    const cur = (await http().get(`${api}/admin/roles/${mgrRole.id}`).set(admin.headers).expect(200)).body.data;
    await http()
      .put(`${api}/admin/roles/${mgrRole.id}/policy-overrides`)
      .set(admin.headers)
      .send({ policy: { visit: { radiusM: 300 } }, reason: 'x', version: 0 })
      .expect(200);
    const afterOverride = (await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } })).configVersion;
    await http()
      .patch(`${api}/admin/roles/${mgrRole.id}`)
      .set(admin.headers)
      .send({ description: 'changed', policyPriority: 7, reason: 'x', version: cur.version })
      .expect(200);
    // roll back to the version with the override but without the description / priority change
    const rb = await http()
      .post(`${api}/platform/tenants/${T.tenantId}/config-versions/${afterOverride}/rollback`)
      .set(sa.headers)
      .send({ reason: 'undo description', confirmSecurityChanges: true })
      .expect(200);
    expect(rb.body.data.restored.roles).toBeGreaterThanOrEqual(1);
    const restored = (await http().get(`${api}/admin/roles/${mgrRole.id}`).set(admin.headers).expect(200)).body.data;
    expect(restored.description).toBe(cur.description);
    expect(restored.policyPriority).toBe(cur.policyPriority);
    const hist = (await http().get(`${api}/admin/roles/${mgrRole.id}/history`).set(admin.headers).expect(200)).body
      .data;
    expect((hist as { action: string }[]).map((x) => x.action)).toContain('rolled_back');
    // back to the base: the override is cleared
    await http()
      .post(`${api}/platform/tenants/${T.tenantId}/config-versions/${base}/rollback`)
      .set(sa.headers)
      .send({ reason: 'undo override', confirmSecurityChanges: true })
      .expect(200);
    const ovr = await http().get(`${api}/admin/roles/${mgrRole.id}/policy-overrides`).set(admin.headers);
    expect(ovr.status, JSON.stringify(ovr.body)).toBe(200);
    const ov = ovr.body.data;
    expect(ov.policy).toEqual({});
    // a rollback that takes the mobile channel away revokes the mobile session
    const v2 = (await http().get(`${api}/admin/roles/${mgrRole.id}`).set(admin.headers).expect(200)).body.data;
    const webOnly = ['employee.record.view', 'portal.manager.access'];
    const snapRow = await h.owner.tenantConfigSnapshot.findFirstOrThrow({
      where: { tenantId: T.tenantId, configVersion: base },
    });
    const data = snapRow.snapshotData as { roles: { id: string; permissionKeys: string[] }[] };
    data.roles = data.roles.map((r) => (r.id === mgrRole.id ? { ...r, permissionKeys: webOnly } : r));
    await h.owner.tenantConfigSnapshot.update({ where: { id: snapRow.id }, data: { snapshotData: data } });
    expect(v2.permissionKeys).toContain('portal.mobile.access');
    const rb2 = await http()
      .post(`${api}/platform/tenants/${T.tenantId}/config-versions/${base}/rollback`)
      .set(sa.headers)
      .send({ reason: 'web only', confirmSecurityChanges: true })
      .expect(200);
    expect(rb2.body.data.revokedSessions).toBeGreaterThanOrEqual(1);
    expect((await http().get(`${api}/mobile/bootstrap`).set(mgrMobile.headers)).status).toBe(401);
  });
});
