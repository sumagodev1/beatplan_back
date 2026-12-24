import { randomUUID } from 'node:crypto';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  type Session,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
type Nav = { key: string; pinned?: boolean; children: Nav[] };
type MobileNav = { tabs: Nav[]; drawer: Nav[] };

/**
 * PHASE10_CONTRACT §7.1 (step N.1, module B1): mobile navigation (pinned Home / Sync, manager tabs, new drawer items,
 * records with `entity.*.view`), policy field attendance.startFieldWorkStep with hi / mr labels, platform setting
 * deviceTimeRequiredFromBuild (Super Admin, app-config), role names as terminology terms.
 */
describeDb('Phase 10 N.1 — navigation, policy labels, deviceTime setting, role terms (§7.1)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let admin: WebSession;
  let sa: Awaited<ReturnType<typeof platformLogin>>;
  const get = (path: string, s: { headers: Record<string, string> }) => h.http().get(`${api}${path}`).set(s.headers);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10N');
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    sa = await platformLogin(h);
  });
  afterAll(async () => {
    await h?.owner.appVersion.updateMany({ data: { deviceTimeRequiredFromBuild: null } });
    await h?.close();
  });

  const nav = async (s: Session) => (await get('/mobile/bootstrap', s).expect(200)).body.data.navigation as MobileNav;

  it('field user: Home · Today · Outlets · Sync (Home / Sync pinned); field drawer items; no manager items', async () => {
    const n = await nav(field);
    expect(n.tabs.map((t) => t.key)).toEqual(['home', 'today', 'outlets', 'sync']);
    expect(n.tabs.filter((t) => t.pinned).map((t) => t.key)).toEqual(['home', 'sync']);
    const d = n.drawer.map((x) => x.key);
    for (const k of ['tasks', 'expenses', 'leave', 'map', 'activity', 'permissions', 'settings', 'notifications'])
      expect(d, k).toContain(k);
    for (const k of ['team', 'team-exceptions', 'team-tasks', 'records', 'forms']) expect(d, k).not.toContain(k);
    expect(new Set(d).size).toBe(d.length);
  });

  it('manager: Home · Team · Approvals · Sync; Today / Outlets overflow to the top of the drawer; no duplicates', async () => {
    const n = await nav(mgrPhone);
    expect(n.tabs.map((t) => t.key)).toEqual(['home', 'team', 'approvals', 'sync']);
    const d = n.drawer.map((x) => x.key);
    expect(d.slice(0, 2)).toEqual(['today', 'outlets']);
    for (const k of ['team-exceptions', 'team-tasks']) expect(d, k).toContain(k);
    expect(d).not.toContain('approvals');
    expect(new Set([...d, ...n.tabs.map((t) => t.key)]).size).toBe(d.length + n.tabs.length);
    // the same menu through /auth/me (GET /me/navigation is the web surface reader)
    const web = (await get('/me/navigation?surface=MOBILE_TAB', mgrPhone).expect(200)).body.data as Nav[];
    expect(web.map((t) => t.key)).toEqual(expect.arrayContaining(['home', 'team', 'approvals', 'today', 'sync']));
  });

  it('web Manager portal: "Records" (mgr-records, /mgr/records) only with entity.*.view and the entity module', async () => {
    const L3 = (en: string) => ({ en, hi: en, mr: en });
    const mgrWeb = await webLogin(h, A.code, '9876543211');
    type WebNav = { key: string; route: string | null; children?: WebNav[] };
    const flat = (items: WebNav[]): WebNav[] => items.flatMap((i) => [i, ...flat(i.children ?? [])]);
    const keys = async () =>
      flat((await get('/me/navigation?surface=WEB_MANAGER', mgrWeb).expect(200)).body.data as WebNav[]);
    expect((await keys()).map((i) => i.key)).not.toContain('mgr-records');
    const post = (path: string, body: object) =>
      h
        .http()
        .post(`${api}${path}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    await post('/admin/studio/entities', {
      key: 'navkit',
      labels: L3('Kit'),
      pluralLabels: L3('Kits'),
      definition: {
        schema: { schemaVersion: 1, fields: [{ key: 'tag', type: 'text', labels: L3('Tag'), required: true }] },
        titleTemplate: '{tag}',
        searchFields: ['tag'],
        ownerMode: 'CREATOR',
      },
      reason: 'r',
    }).expect(201);
    await post('/admin/studio/entities/navkit/publish', { version: 1, reason: 'go' }).expect(201);
    const roles = (await get('/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    const id = roles.find((r) => r.key === 'MANAGER')!.id;
    const role = (await get(`/admin/roles/${id}`, admin).expect(200)).body.data;
    await h
      .http()
      .patch(`${api}/admin/roles/${id}`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({
        permissionKeys: [...role.permissionKeys, 'entity.navkit.view'],
        reason: 'records',
        version: role.version,
      })
      .expect(200);
    const item = (await keys()).find((i) => i.key === 'mgr-records');
    expect(item).toMatchObject({ route: '/mgr/records' });
  });

  it('policy field attendance.startFieldWorkStep (default false) with en / hi / mr labels; every field has hi / mr', async () => {
    const o = (await get('/admin/policies', admin).expect(200)).body.data as {
      fields: { path: string; kind: string; default: unknown; labels: Record<string, string> }[];
      effective: { attendance: Record<string, unknown> };
    };
    const f = o.fields.find((x) => x.path === 'attendance.startFieldWorkStep')!;
    expect(f).toMatchObject({ kind: 'bool', default: false, orgOnly: false });
    expect(f.labels.hi).toMatch(/फ़ील्ड/);
    expect(f.labels.mr).toMatch(/फील्ड/);
    expect(o.effective.attendance.startFieldWorkStep).toBe(false);
    expect(o.fields.every((x) => !!x.labels.hi && !!x.labels.mr)).toBe(true);
  });

  it('Super Admin sets deviceTimeRequiredFromBuild per platform → release row + app-config; audited; null clears', async () => {
    const rel = await h
      .http()
      .post(`${api}/platform/app-versions`)
      .set(sa.headers)
      .send({
        reason: 'Phase 10 deviceTime policy test',
        platform: 'android',
        versionName: '1.10.0',
        buildNumber: 9_100,
        storeUrl: 'https://play.google.com/store/apps/details?id=com.sumago.beatplan',
        latestBuild: (await h.owner.appVersion.findUniqueOrThrow({ where: { platform: 'android' } })).latestBuild,
        deviceTimeRequiredFromBuild: 2,
      })
      .expect(200);
    expect(rel.body.data.deviceTimeRequiredFromBuild).toBe(2);
    const cfg = (await h.http().get(`${api}/app-config`).set(ANDROID(1)).expect(200)).body.data;
    expect(cfg.deviceTimeRequiredFromBuild).toBe(2);
    const ios = (
      await h
        .http()
        .get(`${api}/app-config`)
        .set({ ...ANDROID(1), 'X-App-Platform': 'ios' })
    ).body.data;
    expect(ios?.deviceTimeRequiredFromBuild ?? null).toBeNull();
    const audit = await h.owner.platformAuditLog.findFirst({
      where: { entityId: rel.body.data.id, action: 'platform.app_version.created' },
    });
    expect((audit!.after as { policy: Record<string, unknown> }).policy.deviceTimeRequiredFromBuild).toBe(2);
    const cleared = await h
      .http()
      .patch(`${api}/platform/app-versions/${rel.body.data.id}`)
      .set(sa.headers)
      .send({ reason: 'Phase 10 deviceTime policy test', deviceTimeRequiredFromBuild: null })
      .expect(200);
    expect(cleared.body.data.deviceTimeRequiredFromBuild).toBeNull();
    await h
      .http()
      .patch(`${api}/platform/app-versions/${rel.body.data.id}`)
      .set(sa.headers)
      .send({ reason: 'Phase 10 deviceTime policy test', deviceTimeRequiredFromBuild: -1 })
      .expect(400);
    // an organization user cannot change the platform setting
    await h
      .http()
      .patch(`${api}/platform/app-versions/${rel.body.data.id}`)
      .set(admin.headers)
      .send({ reason: 'Phase 10 deviceTime policy test', deviceTimeRequiredFromBuild: 3 })
      .expect((r) => expect([401, 403]).toContain(r.status));
    await h.owner.appRelease.delete({ where: { id: rel.body.data.id } });
  });

  it('role names are terminology terms role_<template> in hi / mr; an organization can rename them', async () => {
    const hi = (await get('/me/terminology?lang=hi', field).expect(200)).body.data as { terms: Record<string, string> };
    expect(hi.terms.role_field_employee).toBe('फ़ील्ड कर्मचारी');
    expect(hi.terms.role_manager).toBe('मैनेजर');
    expect(hi.terms).not.toHaveProperty('role_super_admin');
    const mr = (await get('/me/terminology?lang=mr', field).expect(200)).body.data as { terms: Record<string, string> };
    expect(mr.terms.role_field_employee).toBe('फील्ड कर्मचारी');
    const cur = (await get('/admin/terminology', admin).expect(200)).body.data as { version: number };
    await h
      .http()
      .put(`${api}/admin/terminology`)
      .set({ ...admin.headers, 'Idempotency-Key': crypto.randomUUID() })
      .send({
        terms: { role_field_employee: { en: 'Sales Rep', hi: 'सेल्स प्रतिनिधि' } },
        version: cur.version,
        reason: 'Phase 10 role term test',
      })
      .expect(200);
    const after = (await get('/me/terminology?lang=hi', field).expect(200)).body.data as {
      terms: Record<string, string>;
    };
    expect(after.terms.role_field_employee).toBe('सेल्स प्रतिनिधि');
  });
});
