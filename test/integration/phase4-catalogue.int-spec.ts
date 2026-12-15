import { randomUUID } from 'node:crypto';
import {
  DEMO_PASSWORD,
  createHarness,
  describeDb,
  type Harness,
  platformLogin,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';

type Perm = {
  key: string;
  channel: string;
  selectable: boolean;
  unavailableReason: string | null;
  moduleKey: string | null;
};
type Group = { key: string; permissions: Perm[] };

describeDb('Phase 4 — permission catalogue (§1) and template key validation (S-L6)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('GET /admin/permissions lists the tenant catalogue by group; PLATFORM keys never listed', async () => {
    const T = await seedTestTenant(h, 'PCAT');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const r = await h.http().get(`${api}/admin/permissions`).set(admin.headers).expect(200);
    const groups = r.body.data.groups as Group[];
    expect(r.body.data.catalogueVersion).toBeGreaterThanOrEqual(1);
    const perms = groups.flatMap((g) => g.permissions);
    expect(perms.length).toBeGreaterThanOrEqual(79);
    expect(perms.find((p) => p.channel === 'PLATFORM')).toBeUndefined();
    expect(groups.find((g) => g.key === 'platform')).toBeUndefined();
    // ENTERPRISE plan: every module is enabled → everything selectable
    expect(perms.every((p) => p.selectable)).toBe(true);
    expect(perms.find((p) => p.key === 'att.record.mark')).toMatchObject({
      channel: 'MOBILE',
      moduleKey: 'attendance',
    });
  });

  it('permissions of modules not in the plan are selectable:false with MODULE_NOT_ENABLED', async () => {
    const T = await seedTestTenant(h, 'PSTR', { planKey: 'STARTER' });
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const r = await h.http().get(`${api}/admin/permissions`).set(admin.headers).expect(200);
    const perms = (r.body.data.groups as Group[]).flatMap((g) => g.permissions);
    expect(perms.find((p) => p.key === 'gps.live.view')).toMatchObject({
      selectable: false,
      unavailableReason: 'MODULE_NOT_ENABLED',
    });
    expect(perms.find((p) => p.key === 'visit.record.view')).toMatchObject({
      selectable: true,
      unavailableReason: null,
    });
    expect(perms.find((p) => p.key === 'employee.record.view')).toMatchObject({ selectable: true, moduleKey: null });
  });

  it('platform templates refuse unknown and PLATFORM permission keys (400 with the path)', async () => {
    const sa = await platformLogin(h);
    const std = (await h.http().get(`${api}/platform/templates/STANDARD`).set(sa.headers).expect(200)).body.data;
    const bundle = structuredClone(std.bundle) as { roles: { permissionKeys: string[] }[] };
    bundle.roles[0]!.permissionKeys = [...bundle.roles[0]!.permissionKeys, 'nope.not.real', 'platform.tenant.manage'];
    const r = await h
      .http()
      .post(`${api}/platform/templates`)
      .set(sa.headers)
      .send({ key: `TPL_${randomUUID().slice(0, 6).toUpperCase()}`, name: 'Bad', bundle, reason: 'test' })
      .expect(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
    const paths = (r.body.error.details as { path: string }[]).map((d) => d.path);
    expect(paths).toHaveLength(2);
    expect(paths[0]).toMatch(/^bundle\.roles\.0\.permissionKeys\.\d+$/);
  });

  it('seeded system roles carry catalogue keys only (legacy keys are gone)', async () => {
    const T = await seedTestTenant(h, 'PLEG');
    const cat = new Set((await h.owner.permissionCatalogue.findMany({ select: { key: true } })).map((p) => p.key));
    const roles = await h.owner.role.findMany({ where: { tenantId: T.tenantId } });
    expect(roles.length).toBeGreaterThanOrEqual(3);
    for (const r of roles) for (const k of r.permissionKeys) expect(cat.has(k), `${r.key}:${k}`).toBe(true);
  });
});
