/**
 * Phase 3 review fixes — settings slice: rollback preview (D6), security-change confirmation, snapshot validation,
 * soft-deleted roles (F9 / C-L3), resend-invite reason + admin target (S-L4) and the in-transaction org-code check
 * (S-L11).
 */
import { randomUUID } from 'node:crypto';
import { createHarness, describeDb, type Harness, platformLogin, wizardPayload } from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 review — rollback preview, security confirmation, roles, resend-invite, org code', () => {
  let h: Harness;
  let sa: SA;
  let viewer: SA;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
  });
  afterAll(async () => h.close());

  const get = (path: string, who: SA = sa) => h.http().get(`${api}/platform${path}`).set(who.headers);
  const post = (path: string, body: object, who: SA = sa) =>
    h.http().post(`${api}/platform${path}`).set(who.headers).send(body);
  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const body = wizardPayload(over);
    const r = await post('/tenants', body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { id: r.body.data.tenant.id as string, code: body.company.code };
  };
  const brand = (id: string, primaryColor: string) =>
    h
      .http()
      .put(`${api}/platform/tenants/${id}/branding`)
      .set(sa.headers)
      .send({ primaryColor, reason: 'Bump version' })
      .expect(200);

  it('preview lists {area,key,from,to}, needs no confirmation for cosmetic changes and changes nothing', async () => {
    const t = await onboard();
    await brand(t.id, '#222222'); // v2
    const p = await get(`/tenants/${t.id}/config-versions/1/rollback-preview`, viewer).expect(200);
    expect(p.body.data).toMatchObject({ version: 1, currentVersion: 2, securityChanges: false, warnings: [] });
    expect(p.body.data.changes).toEqual([{ area: 'branding', key: 'primaryColor', from: '#222222', to: '#123456' }]);
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).configVersion).toBe(2);
    expect((await get(`/tenants/${t.id}/config-versions/2/rollback-preview`).expect(409)).body.error.code).toBe(
      'INVALID_TRANSITION',
    );
    await get(`/tenants/${t.id}/config-versions/99/rollback-preview`).expect(404);
    await post(`/tenants/${t.id}/config-versions/1/rollback`, { reason: 'Cosmetic undo' }).expect(200);
  });

  it('auth / device policy and role permission changes need confirmSecurityChanges (409 → 200)', async () => {
    const t = await onboard();
    const tenant = await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } });
    const policies = tenant.policyDefaults as Record<string, unknown>;
    await h.owner.tenant.update({
      where: { id: t.id },
      data: { policyDefaults: { ...policies, auth: { ...(policies.auth as object), edgeFlag: true } } },
    });
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: t.id, key: 'FIELD_EMPLOYEE' } });
    await h.owner.role.update({
      where: { id: role.id },
      data: { permissionKeys: [...role.permissionKeys, 'x.extra'] },
    });
    await brand(t.id, '#333333'); // v2 captures all of it

    const p = await get(`/tenants/${t.id}/config-versions/1/rollback-preview`).expect(200);
    expect(p.body.data.securityChanges).toBe(true);
    expect(p.body.data.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ area: 'policies', key: 'auth' }),
        expect.objectContaining({ area: 'roles', key: 'FIELD_EMPLOYEE' }),
        // Shared web rule: permission changes are also listed under their own area.
        expect.objectContaining({ area: 'permissions', key: 'FIELD_EMPLOYEE' }),
        expect.objectContaining({ area: 'branding', key: 'primaryColor' }),
      ]),
    );
    const refused = await post(`/tenants/${t.id}/config-versions/1/rollback`, { reason: 'Undo' }).expect(409);
    expect(refused.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'SECURITY_CHANGES_REQUIRE_CONFIRMATION' },
    });
    expect(refused.body.error.details.changes.map((c: { area: string }) => c.area).sort()).toEqual([
      'permissions',
      'policies',
      'roles',
    ]);
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).configVersion).toBe(2);
    await post(`/tenants/${t.id}/config-versions/1/rollback`, { reason: 'Undo', confirmSecurityChanges: false }).expect(
      409,
    );

    const ok = await post(`/tenants/${t.id}/config-versions/1/rollback`, {
      reason: 'Undo',
      confirmSecurityChanges: true,
    }).expect(200);
    expect(ok.body.data.configVersion).toBe(3);
    const after = await h.owner.role.findUniqueOrThrow({ where: { id: role.id } });
    expect(after.permissionKeys).toEqual(role.permissionKeys);
    expect(after.version).toBe(role.version + 1);
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).policyDefaults).toEqual(policies);
    const audit = await h.owner.platformAuditLog.findFirstOrThrow({
      where: { tenantId: t.id, action: 'platform.tenant.config_rolled_back' },
    });
    expect(audit.after).toMatchObject({ securityChanges: true });
  });

  it('a stored snapshot that fails the schema is refused (409 INVALID_SNAPSHOT), nothing written', async () => {
    const t = await onboard();
    await brand(t.id, '#444444');
    await h.owner.tenantConfigSnapshot.updateMany({
      where: { tenantId: t.id, configVersion: 1 },
      data: { snapshotData: { schema: 1, tenant: {}, terminology: 'broken' } },
    });
    const p = await get(`/tenants/${t.id}/config-versions/1/rollback-preview`).expect(409);
    expect(p.body.error.details.reason).toBe('INVALID_SNAPSHOT');
    const r = await post(`/tenants/${t.id}/config-versions/1/rollback`, {
      reason: 'Try',
      confirmSecurityChanges: true,
    }).expect(409);
    expect(r.body.error.details.reason).toBe('INVALID_SNAPSHOT');
    const tenant = await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } });
    expect(tenant.configVersion).toBe(2);
    expect(tenant.branding).toMatchObject({ primaryColor: '#444444' });
  });

  it('roles created after the version are soft-deleted (row kept, version + 1); the key can be re-created and rolled forward', async () => {
    const t = await onboard();
    const extra = await h.owner.role.create({
      data: { tenantId: t.id, key: 'REVIEW_EXTRA', name: 'Extra', permissionKeys: ['a.b'] },
    });
    await brand(t.id, '#555555'); // v2 has REVIEW_EXTRA
    const p = await get(`/tenants/${t.id}/config-versions/1/rollback-preview`).expect(200);
    expect(p.body.data.changes).toEqual(
      expect.arrayContaining([{ area: 'roles', key: 'REVIEW_EXTRA', from: expect.any(Object), to: null }]),
    );
    await post(`/tenants/${t.id}/config-versions/1/rollback`, {
      reason: 'Drop extra',
      confirmSecurityChanges: true,
    }).expect(200);
    const row = await h.owner.role.findUniqueOrThrow({ where: { id: extra.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.version).toBe(extra.version + 1);
    // The key is free again for a new live role; a soft-deleted role never authorizes anything.
    const again = await h.owner.role.create({
      data: { tenantId: t.id, key: 'REVIEW_EXTRA', name: 'Again', permissionKeys: ['c.d'] },
    });
    const user = await h.owner.user.create({
      data: { tenantId: t.id, employeeCode: `RX-${randomUUID().slice(0, 4)}`, name: 'Holder', mobile: '9133333333' },
    });
    await h.owner.userRole.create({ data: { tenantId: t.id, userId: user.id, roleId: again.id } });
    const fwd = await post(`/tenants/${t.id}/config-versions/2/rollback`, {
      reason: 'Back to v2',
      confirmSecurityChanges: true,
    }).expect(200);
    expect(fwd.body.data.warnings.join(' ')).toContain('REVIEW_EXTRA');
    expect(await h.owner.role.count({ where: { tenantId: t.id, key: 'REVIEW_EXTRA', deletedAt: null } })).toBe(1);
    expect((await h.owner.role.findUniqueOrThrow({ where: { id: extra.id } })).deletedAt).not.toBeNull();
  });

  it('resend-invite: reason required, target must hold an admin role, reason is audited', async () => {
    const t = await onboard();
    const path = `/tenants/${t.id}/admin/resend-invite`;
    expect((await post(path, {}).expect(400)).body.error.code).toBe('VALIDATION_FAILED');
    const fe = await h.owner.role.findFirstOrThrow({ where: { tenantId: t.id, key: 'FIELD_EMPLOYEE' } });
    const user = await h.owner.user.create({
      data: { tenantId: t.id, employeeCode: 'FE-1', name: 'Field', mobile: '9144444444', email: 'fe@example.test' },
    });
    await h.owner.userRole.create({ data: { tenantId: t.id, userId: user.id, roleId: fe.id } });
    const notAdmin = await post(path, { userId: user.id, reason: 'Wrong person' }).expect(400);
    expect(notAdmin.body.error).toMatchObject({ code: 'VALIDATION_FAILED' });
    await post(path, { userId: randomUUID(), reason: 'Unknown' }).expect(404);
    const ok = await post(path, { reason: 'Admin lost the e-mail' }).expect(200);
    expect(ok.body.data.status).toBe('SENT');
    const audit = await h.owner.platformAuditLog.findFirstOrThrow({
      where: { tenantId: t.id, action: 'platform.tenant.invitation_sent', reason: 'Admin lost the e-mail' },
    });
    expect(audit.actorPlatformUserId).toBe(sa.id);
  });

  it('org code: an activation committed while the edit waits wins (check inside the transaction)', async () => {
    const t = await onboard({ subscription: { trial: true } });
    let patch: Promise<{ status: number; body: { error?: { details?: { reason?: string } } } }> | undefined;
    await h.owner.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${t.id}::uuid FOR UPDATE`;
      patch = Promise.resolve(
        h
          .http()
          .patch(`${api}/platform/tenants/${t.id}`)
          .set(sa.headers)
          .send({ code: `NEW${randomUUID().slice(0, 5).toUpperCase()}`, reason: 'Rename' }),
      );
      await new Promise((r) => setTimeout(r, 500)); // the PATCH passed its first check and waits for the row lock
      await tx.tenant.update({ where: { id: t.id }, data: { status: 'ACTIVE', activatedAt: new Date() } });
    });
    const r = await patch!;
    expect(r.status).toBe(409);
    expect(r.body.error?.details?.reason).toBe('IMMUTABLE_AFTER_ACTIVATION');
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).code).toBe(t.code);
  });
});
