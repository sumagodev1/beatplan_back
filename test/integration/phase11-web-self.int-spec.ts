import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';

/** PHASE11_CONTRACT §13.B7a-3: what live pages of the web had no server source for. */
describeDb('Phase 11 — own leave, own profile, languages and device limit for the web', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let employee: WebSession; // leave.request.create only, scope OWN
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let field: Session;

  type S = { headers: Record<string, string> };
  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const send = (method: 'post' | 'patch' | 'put', path: string, body: object, s: S) =>
    h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P11W');
    B = await seedTestTenant(h, 'P11X');
    const { tenantId, userId } = A;
    const role = await h.owner.role.create({
      data: {
        tenantId,
        key: 'SELF_WEB_T',
        name: 'Own things on the web',
        permissionKeys: ['portal.employee.access', 'leave.request.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'BOTH',
        confirmedChannel: 'BOTH',
      },
    });
    await h.owner.userRole.create({ data: { tenantId, userId, roleId: role.id } });
    const cred = await h.owner.userCredential.findFirstOrThrow({ where: { tenantId, userId: A.managerId } });
    await h.owner.userCredential.upsert({
      where: { tenantId_userId: { tenantId, userId } },
      create: { tenantId, userId, passwordHash: cred.passwordHash },
      update: { passwordHash: cred.passwordHash },
    });
    field = await login(h, A.code);
    employee = await webLogin(h, A.code, '9876543210', DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211', DEMO_PASSWORD);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h?.close());

  describe('GET /me/leave', () => {
    it('an employee without manager rights sees the own balances and requests; the same as on the phone', async () => {
      await send(
        'post',
        '/admin/leave/balances/adjust',
        { userId: A.userId, typeCode: 'CASUAL', year: Number(A.today.slice(0, 4)), delta: 3, reason: 'Opening' },
        mgr,
      );
      const r = (await get('/me/leave', employee).expect(200)).body.data;
      expect(r.balances.length).toBeGreaterThan(0);
      expect(new Set(r.balances.map((b: { userId: string }) => b.userId))).toEqual(new Set([A.userId]));
      expect(r).toEqual((await get('/mobile/leave', field).expect(200)).body.data);
      await get('/admin/leave/balances', employee).expect(403);
    });

    it('whatever is sent as a parameter, it is the own data only', async () => {
      const own = (await get('/me/leave', employee).expect(200)).body.data;
      for (const q of [`userId=${A.managerId}`, `mine=false&nodeId=${randomUUID()}`, `userId=${B.userId}`])
        expect((await get(`/me/leave?${q}`, employee).expect(200)).body.data).toEqual(own);
      expect(own.balances.every((b: { userId: string }) => b.userId === A.userId)).toBe(true);
    });

    it('phone token, missing permission, no token, module off: refused', async () => {
      await get('/me/leave', field).expect(403);
      await h.http().get(`${api}/me/leave`).set({ 'X-App-Platform': 'web' }).expect(401);
      const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'SELF_WEB_T' } });
      const keys = (await h.owner.userRole.findMany({ where: { userId: A.userId } })).map((x) => x.roleId);
      const held = await h.owner.role.findMany({ where: { id: { in: keys } } });
      const without = async (off: boolean) => {
        for (const x of held)
          await h.owner.role.update({
            where: { id: x.id },
            data: {
              permissionKeys: off
                ? x.permissionKeys.filter((k) => !['leave.request.create', 'att.record.mark'].includes(k))
                : x.permissionKeys,
            },
          });
        await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
      };
      expect(held.map((x) => x.id)).toContain(role.id);
      await without(true);
      await get('/me/leave', employee).expect(403);
      await without(false);
      await get('/me/leave', employee).expect(200);
    });
  });

  describe('/auth/me employeeProfile', () => {
    const profile = async (s: S = employee) =>
      (await get('/auth/me', s).expect(200)).body.data.employeeProfile as Record<string, unknown>;

    it('status, shift of the calendar in force, office of the territory or the own one', async () => {
      const p = await profile();
      expect(p.status).toBe('ACTIVE');
      expect(p.shift).toMatchObject({ code: 'GENERAL', start: '09:30' });
      expect(p.offices).toEqual([]);
      expect(p).not.toHaveProperty('workMode');

      const office = (code: string, name: string, more: object = {}) =>
        h.owner.geofence.create({
          data: {
            tenantId: A.tenantId,
            code,
            name,
            shape: 'CIRCLE',
            centerLat: 20.05,
            centerLng: 73.85,
            radiusM: 200,
            minLat: 20.048,
            maxLat: 20.052,
            minLng: 73.848,
            maxLng: 73.852,
            typeCode: 'OFFICE',
            ...more,
          },
        });
      const place = await h.owner.nodeUserAssignment.findFirstOrThrow({
        where: { userId: A.userId, treeKey: 'TERRITORY', isPrimary: true },
      });
      const top = await h.owner.hierarchyClosure.findFirstOrThrow({
        where: { descendantId: place.nodeId },
        orderBy: { depth: 'desc' },
      });
      const nashik = await office('OF-1', 'Nashik office', { territoryNodeId: top.ancestorId });
      await office('OF-2', 'A shop', { territoryNodeId: place.nodeId, typeCode: 'CUSTOMER' });
      expect((await profile()).offices).toEqual([{ id: nashik.id, code: 'OF-1', name: 'Nashik office' }]);
      const own = await office('OF-3', 'Pune office');
      await h.owner.employeeProfile.upsert({
        where: { tenantId_userId: { tenantId: A.tenantId, userId: A.userId } },
        create: { tenantId: A.tenantId, userId: A.userId, officeGeofenceId: own.id },
        update: { officeGeofenceId: own.id },
      });
      expect((await profile()).offices).toEqual([{ id: own.id, code: 'OF-3', name: 'Pune office' }]);
      // the same offices attendance uses
      const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
      const pd = (t.policyDefaults ?? {}) as Record<string, object>;
      const attendance = { ...pd.attendance, geofenceRequired: true, geofenceAnchor: 'OFFICE' };
      await h.owner.tenant.update({
        where: { id: A.tenantId },
        data: { policyDefaults: { ...pd, attendance }, configVersion: { increment: 1 } },
      });
      const today = (await get('/mobile/attendance/today', field).expect(200)).body.data;
      expect(today.anchors).toMatchObject([{ kind: 'OFFICE', name: 'Pune office' }]);

      await h.owner.shift.updateMany({ where: { tenantId: A.tenantId }, data: { active: false } });
      expect((await profile()).shift).toBeNull();
      await h.owner.shift.updateMany({ where: { tenantId: A.tenantId }, data: { active: true } });
    });
  });

  describe('/me/preferences', () => {
    const setLang = (language: string | null, s: S = employee) => send('patch', '/me/preferences', { language }, s);
    const offer = (languages: string[], defaultLanguage: string) =>
      h.owner.orgSettings.update({ where: { tenantId: A.tenantId }, data: { languages, defaultLanguage } });

    it('the languages of the organization; others are refused, a stored one may be sent back', async () => {
      expect((await get('/me/preferences', employee).expect(200)).body.data).toEqual({
        language: null,
        languages: ['en', 'hi', 'mr'],
        defaultLanguage: 'en',
      });
      await setLang('mr').expect(200);
      await offer(['en', 'hi'], 'hi');
      const now = { language: 'mr', languages: ['en', 'hi'], defaultLanguage: 'hi' };
      expect((await get('/me/preferences', employee).expect(200)).body.data).toEqual(now);
      expect((await setLang('mr').expect(200)).body.data).toEqual(now);
      expect((await setLang('hi').expect(200)).body.data.language).toBe('hi');
      const no = await setLang('mr').expect(400);
      expect(no.body.error.details).toEqual([
        { path: 'language', code: 'NOT_IN_LANGUAGES', params: { languages: ['en', 'hi'] } },
      ]);
      expect((await setLang(null).expect(200)).body.data.language).toBeNull();
      // another organization keeps its own list
      expect((await get('/me/preferences', adminB).expect(200)).body.data.languages).toEqual(['en', 'hi', 'mr']);
    });
  });

  describe('effective device limit', () => {
    const devices = async (s: S, q = '') =>
      (await get(`/admin/devices?pageSize=100${q}`, s).expect(200)).body.data as {
        user: { id: string };
        deviceLimit: { maxDevices: number; policySource: string };
      }[];
    const limitOf = async (userId: string, s: S = admin) =>
      (await get(`/admin/employees/${userId}`, s).expect(200)).body.data.deviceLimit as Record<string, unknown> | null;
    const base = { entitlementLimit: null, policyLimit: 20, maxDevices: 20, policySource: 'ORG' };

    it('organization, role and employee override, and the plan; the same in the list and the detail', async () => {
      const { tenantId, userId } = A;
      await login(h, A.code, '9876543211');
      expect(await limitOf(userId)).toEqual({ ...base, entitlementLimit: expect.anything(), activeDevices: 1 });
      const plan = (await limitOf(userId))!.entitlementLimit as number | null;
      const cap = (n: number) => (plan === null ? n : Math.min(n, plan));

      const role = await h.owner.role.findFirstOrThrow({ where: { tenantId, key: 'SELF_WEB_T' } });
      await h.owner.rolePolicyOverride.create({
        data: { tenantId, roleId: role.id, policy: { device: { maxDevicesPerUser: 3 } } },
      });
      expect(await limitOf(userId)).toMatchObject({ policyLimit: 3, maxDevices: cap(3), policySource: 'ROLE' });
      await h.owner.userPolicyOverride.create({
        data: { tenantId, userId, policy: { device: { maxDevicesPerUser: 2 } } },
      });
      const own = (await limitOf(userId))!;
      expect(own).toMatchObject({ policyLimit: 2, maxDevices: cap(2), policySource: 'USER' });

      const list = await devices(admin);
      const { activeDevices, ...same } = own;
      expect(activeDevices).toBe(1);
      expect(list.filter((d) => d.user.id === userId).map((d) => d.deviceLimit)).toEqual([same]);
      expect(list.find((d) => d.user.id === A.managerId)!.deviceLimit).toMatchObject({
        maxDevices: cap(20),
        policySource: 'ORG',
      });
      // what is shown is what registration enforces
      const more = [await login(h, A.code, '9876543210', false), await login(h, A.code, '9876543210', false)];
      const codes = [];
      for (const s of more)
        codes.push(
          (
            await h
              .http()
              .post(`${api}/mobile/devices/register`)
              .set(s.headers)
              .send({ deviceId: s.deviceId, platform: 'android' })
          ).status,
        );
      expect(codes).toEqual(cap(2) === 2 ? [200, 403] : [403, 403]);
    });

    it('permission and scope: without device.record.view for this person there is no limit in the detail', async () => {
      const roles = (await h.owner.userRole.findMany({ where: { userId: A.managerId } })).map((r) => r.roleId);
      const held = await h.owner.role.findMany({ where: { id: { in: roles } } });
      expect(held.some((r) => r.permissionKeys.includes('employee.record.view'))).toBe(true);
      const set = async (f: (keys: string[]) => string[]) => {
        for (const r of held)
          await h.owner.role.update({ where: { id: r.id }, data: { permissionKeys: f(r.permissionKeys) } });
        await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
      };
      await set((k) => k.filter((x) => x !== 'device.record.view'));
      expect(await limitOf(A.userId, mgr)).toBeNull();
      await get('/admin/devices', mgr).expect(403);
      await set((k) => [...new Set([...k, 'device.record.view'])]);
      expect(await limitOf(A.userId, mgr)).toMatchObject({ policySource: 'USER' });
      await set((k) => k);
      await get(`/admin/employees/${A.userId}`, adminB).expect(404);
      expect((await devices(adminB)).some((d) => d.user.id === A.userId)).toBe(false);
    });
  });
});
