import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
type Role = { id: string; key: string; version: number; status: string };

describeDb('Phase 4 — user roles, login channel, me / bootstrap, location disclosure, sync push permissions', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let roles: Role[];
  const role = (key: string) => roles.find((r) => r.key === key)!;
  type Detail = { version: number; roleKeys: string[]; roles: Role[]; channels: string[]; dataScope: string };
  const userDetail = async (id: string, s: WebSession = admin): Promise<Detail> =>
    (await h.http().get(`${api}/admin/users/${id}`).set(s.headers).expect(200)).body.data as Detail;
  const putRoles = (id: string, body: object, s: WebSession = admin) =>
    h.http().put(`${api}/admin/users/${id}/roles`).set(s.headers).send(body);

  beforeAll(async () => {
    h = await createHarness();
    T = await seedTestTenant(h, 'USR');
    admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    roles = (await h.http().get(`${api}/admin/roles`).set(admin.headers).expect(200)).body.data;
  });
  afterAll(async () => h.close());

  it('/auth/me and mobile bootstrap carry permissions, channels, dataScope, roles, authzVersion', async () => {
    const me = (await h.http().get(`${api}/auth/me`).set(admin.headers).expect(200)).body.data;
    expect(me).toMatchObject({ channels: ['WEB', 'MOBILE'], dataScope: 'ORG', roles: [{ key: 'ORG_ADMIN' }] });
    expect(me.permissions).toContain('role.record.manage');
    expect(typeof me.authzVersion).toBe('number');
    const field = await login(h, T.code);
    const b = (await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(200)).body.data;
    expect(b).toMatchObject({
      channels: ['MOBILE'],
      dataScope: 'OWN',
      roles: [{ key: 'FIELD_EMPLOYEE' }],
      mustAcceptLocationDisclosure: false,
      locationDisclosure: { currentVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION },
      authzVersion: me.authzVersion,
    });
    expect(b.permissions).toEqual(expect.arrayContaining(['att.record.mark', 'customer.field.create']));
    const hb = await h
      .http()
      .post(`${api}/mobile/devices/heartbeat`)
      .set(field.headers)
      .send({ appVersion: '1.0.0', appBuild: 1 })
      .expect(200);
    expect(hb.body.data.authzVersion).toBe(me.authzVersion);
  });

  it('user detail: roles with status, channel union, scope; other tenant → 404', async () => {
    const d = await userDetail(T.managerId);
    expect(d.roles.map((r: Role) => r.key)).toEqual(['MANAGER']);
    expect(d.channels.sort()).toEqual(['MOBILE', 'WEB']);
    expect(d.dataScope).toBe('REPORTING_SUBTREE');
    const O = await seedTestTenant(h, 'USRO');
    const other = await webLogin(h, O.code, O.adminEmail, DEMO_PASSWORD);
    await h.http().get(`${api}/admin/users/${T.managerId}`).set(other.headers).expect(404);
    const w = await putRoles(T.managerId, { roleIds: [role('MANAGER').id], reason: 'x', version: 1 }, other);
    expect(w.status).toBe(404);
  });

  it('PUT roles: union of channels; validation; VERSION_CONFLICT; authz_version bumped', async () => {
    const U = await seedTestTenant(h, 'USRA');
    const a = await webLogin(h, U.code, U.adminEmail, DEMO_PASSWORD);
    const rs: Role[] = (await h.http().get(`${api}/admin/roles`).set(a.headers).expect(200)).body.data;
    const r = (k: string) => rs.find((x) => x.key === k)!;
    const before = await userDetail(U.userId, a);
    const ok = await putRoles(
      U.userId,
      { roleIds: [r('FIELD_EMPLOYEE').id, r('ORG_ADMIN').id], reason: 'promote', version: before.version },
      a,
    ).expect(200);
    expect(ok.body.data.channels.sort()).toEqual(['MOBILE', 'WEB']); // MOBILE ∪ WEB (M.2 #12)
    expect(ok.body.data.dataScope).toBe('ORG');
    expect(ok.body.data.roleKeys).toEqual(['FIELD_EMPLOYEE', 'ORG_ADMIN']);
    expect(ok.body.data.revokedSessions).toBe(0);
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: U.tenantId } });
    const me = (await h.http().get(`${api}/auth/me`).set(a.headers).expect(200)).body.data;
    expect(me.authzVersion).toBe(t.authzVersion);

    const stale = await putRoles(
      U.userId,
      { roleIds: [r('FIELD_EMPLOYEE').id], reason: 'x', version: before.version },
      a,
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    const empty = await putRoles(U.userId, { roleIds: [], reason: 'x', version: ok.body.data.version }, a);
    expect(empty.status).toBe(400);
    // A role that is not ACTIVE cannot be given.
    const pending = (
      await h
        .http()
        .post(`${api}/admin/roles`)
        .set(a.headers)
        .send({ key: 'PENDING_R', name: 'P', dataScope: 'OWN', permissionKeys: ['att.record.mark'], reason: 'x' })
        .expect(200)
    ).body.data;
    const inactive = await putRoles(U.userId, { roleIds: [pending.id], reason: 'x', version: ok.body.data.version }, a);
    expect(inactive.status).toBe(400);
    expect(inactive.body.error.details[0]).toMatchObject({ path: 'roleIds.0' });
    // POST /admin/users refuses a non-active role too.
    const create = await h
      .http()
      .post(`${api}/admin/users`)
      .set(a.headers)
      .send({ employeeCode: 'NEW-1', name: 'New', mobile: '9811111111', roleKeys: ['PENDING_R'] });
    expect(create.status).toBe(400);
  });

  it('SELF_LOCKOUT: an admin cannot remove their own last role.record.manage role', async () => {
    const d = await userDetail(T.adminId);
    const r = await putRoles(T.adminId, { roleIds: [role('MANAGER').id], reason: 'oops', version: d.version });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'SELF_LOCKOUT' } });
    expect((await userDetail(T.adminId)).roleKeys).toEqual(['ORG_ADMIN']);
  });

  it('no escalation: a holder of employee.record.edit + role.record.view without role.record.manage cannot give ORG_ADMIN', async () => {
    const E = await seedTestTenant(h, 'USRE');
    const a = await webLogin(h, E.code, E.adminEmail, DEMO_PASSWORD);
    const rs: Role[] = (await h.http().get(`${api}/admin/roles`).set(a.headers).expect(200)).body.data;
    let hr = (
      await h
        .http()
        .post(`${api}/admin/roles`)
        .set(a.headers)
        .send({
          key: 'HR',
          name: 'HR',
          dataScope: 'ORG',
          permissionKeys: ['employee.record.view', 'employee.record.edit', 'role.record.view'],
          reason: 'hr',
        })
        .expect(200)
    ).body.data;
    hr = (
      await h
        .http()
        .post(`${api}/admin/roles/${hr.id}/confirm-channel`)
        .set(a.headers)
        .send({ channel: 'WEB', reason: 'ok', version: hr.version })
        .expect(200)
    ).body.data;
    const mgr = await userDetail(E.managerId, a);
    await putRoles(E.managerId, { roleIds: [hr.id], reason: 'hr', version: mgr.version }, a).expect(200);
    const hrSession = await webLogin(h, E.code, '9876543211', DEMO_PASSWORD);
    const field = await userDetail(E.userId, hrSession);
    const orgAdmin = rs.find((x) => x.key === 'ORG_ADMIN')!;
    const esc = await putRoles(E.userId, { roleIds: [orgAdmin.id], reason: 'x', version: field.version }, hrSession);
    expect(esc.status).toBe(403);
    expect(esc.body.error.code).toBe('FORBIDDEN');
    expect(typeof esc.body.error.details.permission).toBe('string');
  });

  it('channel loss on reassignment revokes the mobile sessions; login on the lost channel → CHANNEL_NOT_ALLOWED', async () => {
    const C = await seedTestTenant(h, 'USRC');
    const a = await webLogin(h, C.code, C.adminEmail, DEMO_PASSWORD);
    const mobile = await login(h, C.code, '9876543211'); // manager: BOTH
    await h.http().get(`${api}/mobile/bootstrap`).set(mobile.headers).expect(200);
    const d = await userDetail(C.managerId, a);
    const auditor = (
      await h
        .http()
        .post(`${api}/admin/roles/from-template`)
        .set(a.headers)
        .send({ templateKey: 'AUDITOR', reason: 'audit' })
        .expect(200)
    ).body.data;
    const conf = (
      await h
        .http()
        .post(`${api}/admin/roles/${auditor.id}/confirm-channel`)
        .set(a.headers)
        .send({ channel: 'WEB', reason: 'ok', version: auditor.version })
        .expect(200)
    ).body.data;
    const r = await putRoles(C.managerId, { roleIds: [conf.id], reason: 'web only', version: d.version }, a).expect(
      200,
    );
    expect(r.body.data.channels).toEqual(['WEB']);
    expect(r.body.data.revokedSessions).toBe(1);
    const gone = await h.http().get(`${api}/mobile/bootstrap`).set(mobile.headers);
    expect(gone.status).toBe(401);
    const otp = await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set(ANDROID())
      .send({ orgCode: C.code, mobile: '9876543211' });
    const v = await h
      .http()
      .post(`${api}/auth/otp/verify`)
      .set(ANDROID())
      .send({ orgCode: C.code, mobile: '9876543211', otp: '123456' });
    expect([otp.status, v.status]).toContain(403);
    const audit = await h.owner.auditLog.findFirst({
      where: { tenantId: C.tenantId, action: 'user.roles_changed', entityId: C.managerId },
    });
    expect(audit?.reason).toBe('web only');
  });

  it('location disclosure: bootstrap flag, field ops BLOCKED with details.reason, accept (idempotent), then accepted', async () => {
    const L = await seedTestTenant(h, 'USRL');
    await h.owner.user.update({
      where: { id: L.userId },
      data: { locationDisclosureAcceptedAt: null, locationDisclosureVersion: null },
    });
    const s = await login(h, L.code);
    const b = (await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data;
    expect(b.mustAcceptLocationDisclosure).toBe(true);
    const op = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Held', category: 'A' } });
    const p1 = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(s.headers)
      .send({ operations: [op] })
      .expect(200);
    expect(p1.body.data.results[0]).toMatchObject({
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'FORBIDDEN', details: { reason: 'LOCATION_DISCLOSURE' } },
    });
    const bad = await h
      .http()
      .post(`${api}/mobile/me/location-disclosure`)
      .set({ ...s.headers, 'Idempotency-Key': crypto.randomUUID() })
      .send({ accepted: false, textVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION });
    expect(bad.status).toBe(400);
    const key = crypto.randomUUID();
    const acc = await h
      .http()
      .post(`${api}/mobile/me/location-disclosure`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send({ accepted: true, textVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION })
      .expect(200);
    const again = await h
      .http()
      .post(`${api}/mobile/me/location-disclosure`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send({ accepted: true, textVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION })
      .expect(200);
    expect(again.body.data.acceptedAt).toBe(acc.body.data.acceptedAt);
    expect(
      await h.owner.auditLog.count({ where: { tenantId: L.tenantId, action: 'user.location_disclosure_accepted' } }),
    ).toBe(1);
    const b2 = (await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data;
    expect(b2.mustAcceptLocationDisclosure).toBe(false);
    // the same (held) operation now succeeds — nothing was lost
    const p2 = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(s.headers)
      .send({ operations: [op] })
      .expect(200);
    expect(p2.body.data.results[0].status).toBe('ACCEPTED');
  });

  it('sync push outside the permissions → BLOCKED_BY_POLICY FORBIDDEN details.permission; pull dataset → 403', async () => {
    const P = await seedTestTenant(h, 'USRP');
    const a = await webLogin(h, P.code, P.adminEmail, DEMO_PASSWORD);
    const rs: Role[] = (await h.http().get(`${api}/admin/roles`).set(a.headers).expect(200)).body.data;
    let att = (
      await h
        .http()
        .post(`${api}/admin/roles`)
        .set(a.headers)
        .send({
          key: 'ATT_ONLY',
          name: 'Attendance only',
          dataScope: 'OWN',
          permissionKeys: ['portal.mobile.access', 'att.record.mark'],
          reason: 'x',
        })
        .expect(200)
    ).body.data;
    att = (
      await h
        .http()
        .post(`${api}/admin/roles/${att.id}/confirm-channel`)
        .set(a.headers)
        .send({ channel: 'MOBILE', reason: 'ok', version: att.version })
        .expect(200)
    ).body.data;
    const d = await userDetail(P.userId, a);
    await putRoles(P.userId, { roleIds: [att.id], reason: 'narrow', version: d.version }, a).expect(200);
    expect(rs.length).toBeGreaterThan(0);
    const s = await login(h, P.code);
    const op = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'X', category: 'A' } });
    const r = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(s.headers)
      .send({ operations: [op] })
      .expect(200);
    expect(r.body.data.results[0]).toMatchObject({
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'FORBIDDEN', details: { permission: 'customer.field.create' } },
    });
    const pull = await h.http().get(`${api}/mobile/sync/pull`).query({ dataset: 'customers' }).set(s.headers);
    expect(pull.status).toBe(403);
    expect(pull.body.error.details.permission).toBe('customer.record.view');
    await h.http().get(`${api}/mobile/sync/pull`).query({ dataset: 'attendance' }).set(s.headers).expect(200);
    await h.http().get(`${api}/mobile/sync/pull`).query({ dataset: 'masters' }).set(s.headers).expect(200);
  });
});
