import { randomUUID } from 'node:crypto';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

describeDb('Phase 3 — branding, custom domains, configuration versions and rollback', () => {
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
  const put = (path: string, body: object, who: SA = sa) =>
    h.http().put(`${api}/platform${path}`).set(who.headers).send(body);
  const post = (path: string, body: object = {}, who: SA = sa) =>
    h.http().post(`${api}/platform${path}`).set(who.headers).send(body);
  const discover = (body: object) => h.http().post(`${api}/auth/discover`).send(body);

  it('branding: validated, contrast warnings, config bump, visible in discover and bootstrap', async () => {
    const T = await seedTestTenant(h, 'BRD');
    const start = await get(`/tenants/${T.tenantId}/branding`, viewer).expect(200);
    expect(start.body.data.branding.primaryColor).toBe('#0F5C57');
    expect(start.body.data.warnings).toEqual([]);

    const r = await put(`/tenants/${T.tenantId}/branding`, {
      primaryColor: '#ffee00',
      appName: 'Acme Field',
      logoUrl: 'https://cdn.example.com/logo.png',
      reason: 'Customer brand refresh',
    }).expect(200);
    expect(r.body.data.branding).toEqual({
      primaryColor: '#FFEE00',
      secondaryColor: null,
      logoUrl: 'https://cdn.example.com/logo.png',
      appName: 'Acme Field',
    });
    expect(r.body.data.warnings).toEqual([expect.objectContaining({ pair: 'primaryColor/white', required: 4.5 })]);
    expect(r.body.data.configVersion).toBe(start.body.data.configVersion + 1);

    const d = await discover({ orgCode: T.code }).expect(200);
    expect(d.body.data).toMatchObject({ branding: { primaryColor: '#FFEE00', appName: 'Acme Field' }, country: 'IN' });
    const s = await login(h, T.code);
    const boot = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);
    expect(boot.body.data.tenant.branding.logoUrl).toBe('https://cdn.example.com/logo.png');

    for (const bad of [
      { primaryColor: 'red', reason: 'x' },
      { logoUrl: 'http://evil.example.com/x.png', reason: 'x' },
      { reason: 'nothing' },
    ]) {
      expect((await put(`/tenants/${T.tenantId}/branding`, bad).expect(400)).body.error.code).toBe('VALIDATION_FAILED');
    }
    await put(`/tenants/${T.tenantId}/branding`, { primaryColor: '#FFEE00', reason: 'same' }).expect(400);
    await put(`/tenants/${T.tenantId}/branding`, { primaryColor: '#000000', reason: 'viewer' }, viewer).expect(403);
    const audit = await h.owner.platformAuditLog.findFirst({
      where: { action: 'platform.tenant.branding_updated', tenantId: T.tenantId },
    });
    expect(audit?.reason).toBe('Customer brand refresh');
  });

  it('custom domains: feature-gated, verification token, verify (mock) → discovery by e-mail, remove', async () => {
    const T = await seedTestTenant(h, 'DOM'); // ENTERPRISE: custom_domain included
    const domain = `crm-${randomUUID().slice(0, 6)}.example.test`;
    const added = await post(`/tenants/${T.tenantId}/domains`, {
      domain: domain.toUpperCase(),
      reason: 'SSO domain',
    }).expect(200);
    expect(added.body.data).toMatchObject({ domain, status: 'PENDING', verifiedAt: null });
    expect(added.body.data.verificationRecord).toMatchObject({
      type: 'TXT',
      name: `_beatplan-verify.${domain}`,
      value: expect.stringMatching(/^beatplan-verify=[0-9a-f]{32}$/),
    });
    await discover({ email: `rep@${domain}` }).expect(404);

    const v = await post(`/tenants/${T.tenantId}/domains/${added.body.data.id}/verify`).expect(200);
    expect(v.body.data).toMatchObject({ status: 'VERIFIED', verificationRecord: null });
    expect((await discover({ email: `rep@${domain}` }).expect(200)).body.data.orgCode).toBe(T.code);

    const bad = await post(`/tenants/${T.tenantId}/domains`, {
      domain: `x-${randomUUID().slice(0, 6)}.invalid`,
      reason: 'Test',
    }).expect(200);
    const failed = await post(`/tenants/${T.tenantId}/domains/${bad.body.data.id}/verify`).expect(200);
    expect(failed.body.data).toMatchObject({ status: 'FAILED', lastError: 'TXT record not found' });

    const other = await seedTestTenant(h, 'DOX');
    expect(
      (await post(`/tenants/${other.tenantId}/domains`, { domain, reason: 'Steal' }).expect(409)).body.error.code,
    ).toBe('DUPLICATE');
    // Domain ids of another organization are not reachable through this organization.
    await post(`/tenants/${other.tenantId}/domains/${added.body.data.id}/verify`).expect(404);
    expect(
      (await post(`/tenants/${T.tenantId}/domains`, { domain: 'not a domain', reason: 'x' }).expect(400)).body.error
        .code,
    ).toBe('VALIDATION_FAILED');

    expect((await get(`/tenants/${T.tenantId}/domains`, viewer).expect(200)).body.data).toHaveLength(2);
    await post(`/tenants/${T.tenantId}/domains/${added.body.data.id}/remove`, { reason: 'Customer left SSO' }).expect(
      200,
    );
    await discover({ email: `rep@${domain}` }).expect(404);

    // GROWTH has no custom_domain feature.
    const g = await post('/tenants', wizardPayload()).expect(200);
    const denied = await post(`/tenants/${g.body.data.tenant.id}/domains`, {
      domain: `g-${randomUUID().slice(0, 6)}.example.test`,
      reason: 'x',
    }).expect(403);
    expect(denied.body.error.code).toBe('FEATURE_NOT_INCLUDED');
  });

  it('snapshot → change → rollback restores configuration (not business data) as a new version', async () => {
    const created = await post('/tenants', wizardPayload()).expect(200);
    const tenantId = created.body.data.tenant.id as string;
    const v1 = created.body.data.tenant.configVersion as number;
    expect(v1).toBe(1);

    // Changes after version 1: branding (API) and configuration rows (as the Phase 4 editors will do).
    await put(`/tenants/${tenantId}/branding`, {
      primaryColor: '#222222',
      appName: 'Changed',
      reason: 'Brand test',
    }).expect(200);
    const term = await h.owner.tenantTerminology.findFirstOrThrow({ where: { tenantId }, orderBy: { key: 'asc' } });
    await h.owner.tenantTerminology.update({ where: { id: term.id }, data: { labels: { en: 'Changed label' } } });
    const value = await h.owner.masterValue.findFirstOrThrow({ where: { tenantId, deletedAt: null } });
    await h.owner.masterValue.update({ where: { id: value.id }, data: { deletedAt: new Date(), active: false } });
    const added = await h.owner.masterValue.create({
      data: { tenantId, listId: value.listId, code: `NEW_${randomUUID().slice(0, 4)}`, labels: { en: 'Added later' } },
    });
    const usersBefore = await h.owner.user.count({ where: { tenantId } });

    const versions = await get(`/tenants/${tenantId}/config-versions`, viewer).expect(200);
    expect(versions.body.data[0]).toMatchObject({ configVersion: 2, changeType: 'branding', current: true });
    const detail = await get(`/tenants/${tenantId}/config-versions/1`, viewer).expect(200);
    expect(detail.body.data.data).toHaveProperty('terminology');

    await post(`/tenants/${tenantId}/config-versions/1/rollback`, { reason: 'Viewer' }, viewer).expect(403);
    const rb = await post(`/tenants/${tenantId}/config-versions/1/rollback`, { reason: 'Undo brand test' }).expect(200);
    expect(rb.body.data).toMatchObject({ restoredFromVersion: 1, configVersion: 3, warnings: [] });
    expect(rb.body.data.restored).toMatchObject({ terminology: 1, masterValues: 2 });

    const tenant = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    expect(tenant.configVersion).toBe(3);
    expect(tenant.branding).toMatchObject({ primaryColor: '#123456' });
    expect((tenant.branding as { appName?: unknown }).appName ?? null).toBeNull();
    const t2 = await h.owner.tenantTerminology.findUniqueOrThrow({ where: { id: term.id } });
    expect(t2.labels).toEqual(term.labels);
    expect(t2.version).toBe(term.version + 1);
    const v2 = await h.owner.masterValue.findUniqueOrThrow({ where: { id: value.id } });
    expect(v2).toMatchObject({ deletedAt: null, active: true });
    const a2 = await h.owner.masterValue.findUniqueOrThrow({ where: { id: added.id } });
    expect(a2.deletedAt).not.toBeNull(); // soft-deleted, never hard-deleted
    expect(await h.owner.user.count({ where: { tenantId } })).toBe(usersBefore);

    const latest = await h.owner.tenantConfigSnapshot.findFirstOrThrow({ where: { tenantId, configVersion: 3 } });
    expect(latest).toMatchObject({ changeType: 'rollback' });
    const audit = await h.owner.auditLog.findFirst({ where: { tenantId, action: 'tenant.config_rolled_back' } });
    expect(audit?.reason).toBe('Undo brand test');

    expect(
      (await post(`/tenants/${tenantId}/config-versions/3/rollback`, { reason: 'Same' }).expect(409)).body.error.code,
    ).toBe('INVALID_TRANSITION');
    await post(`/tenants/${tenantId}/config-versions/99/rollback`, { reason: 'Missing' }).expect(404);
    await post(`/tenants/${tenantId}/config-versions/abc/rollback`, { reason: 'Bad' }).expect(400);
    // Rolling forward again is possible: version 2 is still in history.
    const fwd = await post(`/tenants/${tenantId}/config-versions/2/rollback`, { reason: 'Redo' }).expect(200);
    expect(fwd.body.data.configVersion).toBe(4);
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } })).branding).toMatchObject({
      primaryColor: '#222222',
      appName: 'Changed',
    });
  });
});
