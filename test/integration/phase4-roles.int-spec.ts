import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
type Role = {
  id: string;
  key: string;
  status: string;
  calculatedChannel: string;
  confirmedChannel: string | null;
  version: number;
  permissionKeys: string[];
  userCount: number;
  revokedSessions?: number;
};

describeDb('Phase 4 — roles: state machine, channel confirmation, versions, templates, matrix, history (§3)', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;

  const get = (path: string, s: { headers: Record<string, string> } = admin) =>
    h.http().get(`${api}/admin${path}`).set(s.headers);
  const post = (path: string, body: object, s: { headers: Record<string, string> } = admin) =>
    h.http().post(`${api}/admin${path}`).set(s.headers).send(body);
  const patch = (path: string, body: object) => h.http().patch(`${api}/admin${path}`).set(admin.headers).send(body);
  const create = async (body: object) =>
    (await post('/roles', { reason: 'test', ...body }).expect(200)).body.data as Role;
  let n = 0;
  const key = () => `R_${++n}_${Date.now().toString(36).toUpperCase()}`;

  beforeAll(async () => {
    h = await createHarness();
    T = await seedTestTenant(h, 'ROLE');
    admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  it('create: no permission → DRAFT / NONE; permissions → PENDING_CHANNEL_CONFIRMATION with the calculated channel', async () => {
    const draft = await create({ key: key(), name: 'Draft', dataScope: 'OWN', permissionKeys: [] });
    expect(draft).toMatchObject({ status: 'DRAFT', calculatedChannel: 'NONE', confirmedChannel: null, version: 1 });
    const mob = await create({ key: key(), name: 'Mob', dataScope: 'OWN', permissionKeys: ['att.record.mark'] });
    expect(mob).toMatchObject({ status: 'PENDING_CHANNEL_CONFIRMATION', calculatedChannel: 'MOBILE' });
    const both = await create({
      key: key(),
      name: 'Both',
      dataScope: 'REPORTING_SUBTREE',
      permissionKeys: ['employee.record.view', 'att.record.mark'],
    });
    expect(both.calculatedChannel).toBe('BOTH');
  });

  it('create validates keys: unknown, PLATFORM and duplicate role key are refused', async () => {
    const bad = await post('/roles', {
      key: key(),
      name: 'x',
      dataScope: 'OWN',
      permissionKeys: ['att.record.mark', 'no.such.key', 'platform.tenant.manage'],
      reason: 'x',
    }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    expect((bad.body.error.details as { path: string }[]).map((d) => d.path)).toEqual([
      'permissionKeys.1',
      'permissionKeys.2',
    ]);
    const dup = await post('/roles', { key: 'MANAGER', name: 'x', dataScope: 'OWN', permissionKeys: [], reason: 'x' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE');
    const noReason = await post('/roles', { key: key(), name: 'x', dataScope: 'OWN', permissionKeys: [] });
    expect(noReason.status).toBe(400);
  });

  it('modules not in the plan cannot be selected (400 MODULE_NOT_ENABLED path)', async () => {
    const S = await seedTestTenant(h, 'RSTR', { planKey: 'STARTER' });
    const a = await webLogin(h, S.code, S.adminEmail, DEMO_PASSWORD);
    const r = await post(
      '/roles',
      { key: key(), name: 'x', dataScope: 'OWN', permissionKeys: ['gps.live.view'], reason: 'x' },
      a,
    ).expect(400);
    expect(r.body.error.details[0]).toMatchObject({ path: 'permissionKeys.0' });
    expect(r.body.error.details[0].message).toContain('MODULE_NOT_ENABLED');
  });

  it('M.2 #10: confirmation is required — wrong channel → 409 CHANNEL_CHANGED; matching → ACTIVE; confirm again → 409', async () => {
    const r = await create({ key: key(), name: 'C', dataScope: 'OWN', permissionKeys: ['att.record.mark'] });
    const wrong = await post(`/roles/${r.id}/confirm-channel`, { channel: 'BOTH', reason: 'ok', version: r.version });
    expect(wrong.status).toBe(409);
    expect(wrong.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'CHANNEL_CHANGED', calculatedChannel: 'MOBILE' },
    });
    const ok = await post(`/roles/${r.id}/confirm-channel`, { channel: 'MOBILE', reason: 'ok', version: r.version });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({
      status: 'ACTIVE',
      confirmedChannel: 'MOBILE',
      version: 2,
      confirmedBy: T.adminId,
    });
    expect(typeof ok.body.data.confirmedAt).toBe('string');
    const again = await post(`/roles/${r.id}/confirm-channel`, { channel: 'MOBILE', reason: 'ok', version: 2 });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_TRANSITION');
    // A DRAFT role (no permission) cannot be confirmed either.
    const d = await create({ key: key(), name: 'D', dataScope: 'OWN', permissionKeys: [] });
    const dr = await post(`/roles/${d.id}/confirm-channel`, { channel: 'WEB', reason: 'x', version: 1 });
    expect(dr.status).toBe(409);
    expect(dr.body.error.code).toBe('INVALID_TRANSITION');
  });

  it('permission change on ACTIVE: same channel stays ACTIVE; changed channel → RECONFIRMATION_REQUIRED; back → ACTIVE', async () => {
    let r = await create({ key: key(), name: 'P', dataScope: 'OWN', permissionKeys: ['employee.record.view'] });
    r = (await post(`/roles/${r.id}/confirm-channel`, { channel: 'WEB', reason: 'ok', version: r.version })).body.data;
    r = (
      await patch(`/roles/${r.id}`, {
        permissionKeys: ['employee.record.view', 'audit.log.view'],
        reason: 'more web',
        version: r.version,
      }).expect(200)
    ).body.data;
    expect(r).toMatchObject({ status: 'ACTIVE', calculatedChannel: 'WEB', confirmedChannel: 'WEB' });
    r = (
      await patch(`/roles/${r.id}`, {
        permissionKeys: ['employee.record.view', 'att.record.mark'],
        reason: 'add mobile',
        version: r.version,
      }).expect(200)
    ).body.data;
    expect(r).toMatchObject({ status: 'RECONFIRMATION_REQUIRED', calculatedChannel: 'BOTH', confirmedChannel: 'WEB' });
    expect(r.permissionKeys).toContain('att.record.mark'); // new permissions apply at once
    r = (
      await patch(`/roles/${r.id}`, {
        permissionKeys: ['employee.record.view'],
        reason: 'undo',
        version: r.version,
      }).expect(200)
    ).body.data;
    expect(r).toMatchObject({ status: 'ACTIVE', calculatedChannel: 'WEB' });
    const empty = await patch(`/roles/${r.id}`, { permissionKeys: [], reason: 'x', version: r.version });
    expect(empty.status).toBe(400);
  });

  it('optimistic locking: stale version → 409 VERSION_CONFLICT; two parallel edits of one version → exactly one wins', async () => {
    const r = await create({ key: key(), name: 'V', dataScope: 'OWN', permissionKeys: ['employee.record.view'] });
    const [a, b] = await Promise.all([
      patch(`/roles/${r.id}`, { name: 'A', reason: 'a', version: r.version }),
      patch(`/roles/${r.id}`, { name: 'B', reason: 'b', version: r.version }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const lost = a.status === 409 ? a : b;
    expect(lost.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'VERSION_CONFLICT', currentVersion: 2 },
    });
    const stale = await patch(`/roles/${r.id}`, { name: 'C', reason: 'c', version: 1 });
    expect(stale.status).toBe(409);
  });

  it('history: one version per change with actor and reason; audit rows carry the reason', async () => {
    const r = await create({ key: key(), name: 'H', dataScope: 'OWN', permissionKeys: ['employee.record.view'] });
    await patch(`/roles/${r.id}`, { name: 'H2', reason: 'rename it', version: 1 }).expect(200);
    const hist = await get(`/roles/${r.id}/history`).expect(200);
    expect(hist.body.data).toHaveLength(2);
    expect(hist.body.data[0]).toMatchObject({
      version: 2,
      action: 'updated',
      reason: 'rename it',
      actorUserId: T.adminId,
    });
    expect(hist.body.pagination.total).toBe(2);
    const audits = await h.owner.auditLog.findMany({ where: { tenantId: T.tenantId, entityId: r.id } });
    expect(audits.map((a) => a.action).sort()).toEqual(['role.created', 'role.updated']);
    for (const a of audits) expect(a.reason).toBeTruthy();
  });

  it('deactivate: system role → 409; held role → 409 ROLE_IN_USE userCount; reassign moves users; activate → ACTIVE', async () => {
    const roles = (await get('/roles').expect(200)).body.data as Role[];
    const field = roles.find((x) => x.key === 'FIELD_EMPLOYEE')!;
    const sys = await post(`/roles/${field.id}/deactivate`, { reason: 'x', version: field.version });
    expect(sys.status).toBe(409);
    expect(sys.body.error.details.reason).toBe('SYSTEM_ROLE');

    // custom role with a holder
    let r = await create({ key: key(), name: 'Held', dataScope: 'OWN', permissionKeys: ['att.record.mark'] });
    r = (await post(`/roles/${r.id}/confirm-channel`, { channel: 'MOBILE', reason: 'ok', version: r.version })).body
      .data;
    await h.owner.userRole.create({ data: { tenantId: T.tenantId, userId: T.userId, roleId: r.id } });
    const inUse = await post(`/roles/${r.id}/deactivate`, { reason: 'x', version: r.version });
    expect(inUse.status).toBe(409);
    expect(inUse.body.error).toMatchObject({
      code: 'INVALID_TRANSITION',
      details: { reason: 'ROLE_IN_USE', userCount: 1 },
    });
    const off = await post(`/roles/${r.id}/deactivate`, {
      reason: 'merge',
      version: r.version,
      reassignToRoleId: field.id,
    }).expect(200);
    expect(off.body.data).toMatchObject({ status: 'INACTIVE', userCount: 0 });
    expect(await h.owner.userRole.count({ where: { userId: T.userId, roleId: field.id } })).toBe(1);
    const on = await post(`/roles/${r.id}/activate`, { reason: 'back', version: off.body.data.version }).expect(200);
    expect(on.body.data).toMatchObject({ status: 'ACTIVE', confirmedChannel: 'MOBILE' });
  });

  it('delete: only a never-active role without users; deleted role → 404', async () => {
    const d = await create({ key: key(), name: 'Del', dataScope: 'OWN', permissionKeys: ['employee.record.view'] });
    const del = await h
      .http()
      .delete(`${api}/admin/roles/${d.id}`)
      .set(admin.headers)
      .send({ reason: 'mistake', version: d.version })
      .expect(200);
    expect(del.body.data).toMatchObject({ deleted: true, id: d.id });
    await get(`/roles/${d.id}`).expect(404);
    let a = await create({
      key: key(),
      name: 'Was active',
      dataScope: 'OWN',
      permissionKeys: ['employee.record.view'],
    });
    a = (await post(`/roles/${a.id}/confirm-channel`, { channel: 'WEB', reason: 'ok', version: a.version })).body.data;
    const refused = await h
      .http()
      .delete(`${api}/admin/roles/${a.id}`)
      .set(admin.headers)
      .send({ reason: 'x', version: a.version });
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.reason).toBe('WAS_ACTIVE');
  });

  it('templates (10 of I.11, platform-only ones hidden), from-template, clone, matrix', async () => {
    const t = (await get('/role-templates').expect(200)).body.data as { key: string; calculatedChannel: string }[];
    expect(t.map((x) => x.key)).toEqual(expect.arrayContaining(['ORG_ADMIN', 'MANAGER', 'FIELD_EMPLOYEE', 'AUDITOR']));
    expect(t.map((x) => x.key)).not.toContain('SUPER_ADMIN');
    expect(t.map((x) => x.key)).not.toContain('PARTNER_ADMIN');
    expect(t).toHaveLength(9);
    expect(t.find((x) => x.key === 'FIELD_EMPLOYEE')!.calculatedChannel).toBe('MOBILE');
    for (const x of t as unknown as { descriptionLabels: Record<string, string> }[]) {
      expect(Object.keys(x.descriptionLabels).sort()).toEqual(['en', 'hi', 'mr']);
    }
    const ft = await post('/roles/from-template', { templateKey: 'AUDITOR', key: key(), reason: 'new auditor' }).expect(
      200,
    );
    expect(ft.body.data).toMatchObject({
      status: 'PENDING_CHANNEL_CONFIRMATION',
      calculatedChannel: 'WEB',
      templateKey: 'AUDITOR',
    });
    const sa = await post('/roles/from-template', { templateKey: 'SUPER_ADMIN', key: key(), reason: 'x' });
    expect(sa.status).toBe(400);
    const cl = await post(`/roles/${ft.body.data.id}/clone`, { key: key(), name: 'Copy', reason: 'copy' }).expect(200);
    expect(cl.body.data.permissionKeys).toEqual(ft.body.data.permissionKeys);
    expect(cl.body.data.status).toBe('PENDING_CHANNEL_CONFIRMATION');
    const m = (await get('/roles/matrix').expect(200)).body.data;
    expect(m.permissions).toContain('att.record.mark');
    expect(m.permissions).not.toContain('platform.tenant.manage');
    expect(m.roles.find((x: { key: string }) => x.key === 'ORG_ADMIN').permissionKeys).toContain('role.record.manage');
  });

  it('role change revokes sessions on a channel the holders lost (granted channel = confirmed ∩ calculated, M8)', async () => {
    const R = await seedTestTenant(h, 'RREV');
    const a = await webLogin(h, R.code, R.adminEmail, DEMO_PASSWORD);
    const mgrMobile = await login(h, R.code, '9876543211');
    await h.http().get(`${api}/mobile/bootstrap`).set(mgrMobile.headers).expect(200);
    let mgr = ((await get('/roles', a).expect(200)).body.data as Role[]).find((x) => x.key === 'MANAGER')!;
    // Web-only permissions → calculated WEB ≠ confirmed BOTH → RECONFIRMATION_REQUIRED. Removed permissions vanish at
    // once, so the channel they opened goes too: the mobile session is revoked now, not at confirmation.
    const p = await h
      .http()
      .patch(`${api}/admin/roles/${mgr.id}`)
      .set(a.headers)
      .send({
        permissionKeys: ['employee.record.view', 'portal.manager.access'],
        reason: 'web only',
        version: mgr.version,
      })
      .expect(200);
    mgr = p.body.data;
    expect(mgr).toMatchObject({ status: 'RECONFIRMATION_REQUIRED', confirmedChannel: 'BOTH' });
    expect(p.body.data.revokedSessions).toBeGreaterThanOrEqual(1);
    const gone = await h.http().get(`${api}/mobile/bootstrap`).set(mgrMobile.headers);
    expect(gone.status).toBe(401);
    expect(gone.body.error.details.reason).toBe('SESSION_REVOKED');
    const relog = await h
      .http()
      .post(`${api}/auth/password/login`)
      .set({ 'X-App-Platform': 'android', 'X-App-Version': '1.0.0', 'X-App-Build': '1' })
      .send({ orgCode: R.code, identifier: '9876543211', password: DEMO_PASSWORD });
    expect(relog.status).toBe(403);
    expect(relog.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    const c = await post(
      `/roles/${mgr.id}/confirm-channel`,
      { channel: 'WEB', reason: 'confirm', version: mgr.version },
      a,
    );
    expect(c.status).toBe(200);
    expect(c.body.data).toMatchObject({ status: 'ACTIVE', confirmedChannel: 'WEB', revokedSessions: 0 });
  });

  it('widening a role keeps the previous confirmed channel until the Org Admin confirms (F.6)', async () => {
    const R = await seedTestTenant(h, 'RWID');
    const a = await webLogin(h, R.code, R.adminEmail, DEMO_PASSWORD);
    const web = (
      await post(
        '/roles',
        { key: 'DESK', name: 'Desk', dataScope: 'OWN', permissionKeys: ['employee.record.view'], reason: 'x' },
        a,
      )
    ).body.data as Role;
    const ok = await post(`/roles/${web.id}/confirm-channel`, { channel: 'WEB', reason: 'x', version: web.version }, a);
    expect(ok.status).toBe(200);
    const d = (await h.http().get(`${api}/admin/users/${R.userId}`).set(a.headers).expect(200)).body.data;
    await h
      .http()
      .put(`${api}/admin/users/${R.userId}/roles`)
      .set(a.headers)
      .send({ roleIds: [ok.body.data.id], reason: 'desk only', version: d.version })
      .expect(200);
    const wide = await h
      .http()
      .patch(`${api}/admin/roles/${web.id}`)
      .set(a.headers)
      .send({
        permissionKeys: ['employee.record.view', 'portal.mobile.access', 'att.record.mark'],
        reason: 'x',
        version: ok.body.data.version,
      });
    expect(wide.status).toBe(200);
    expect(wide.body.data).toMatchObject({ status: 'RECONFIRMATION_REQUIRED', confirmedChannel: 'WEB' });
    const u = (await h.http().get(`${api}/admin/users/${R.userId}`).set(a.headers).expect(200)).body.data;
    expect(u.channels).toEqual(['WEB']);
  });

  it('authorization: a user without role.record.view → 403 FORBIDDEN details.permission; other tenant → 404', async () => {
    const mgrWeb = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
    const f = await get('/roles', mgrWeb);
    expect(f.status).toBe(403);
    expect(f.body.error).toMatchObject({ code: 'FORBIDDEN', details: { permission: 'role.record.view' } });
    const O = await seedTestTenant(h, 'ROTH');
    const other = await webLogin(h, O.code, O.adminEmail, DEMO_PASSWORD);
    const mine = ((await get('/roles').expect(200)).body.data as Role[])[0]!;
    await get(`/roles/${mine.id}`, other).expect(404);
    const w = await h
      .http()
      .patch(`${api}/admin/roles/${mine.id}`)
      .set(other.headers)
      .send({ name: 'hack', reason: 'x', version: mine.version });
    expect(w.status).toBe(404);
  });
});
