import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';
type Item = { key: string; route: string | null; permissionKeys: string[]; moduleKey: string | null; children: Item[] };
const keys = (items: Item[]): string[] => items.flatMap((i) => [i.key, ...keys(i.children)]);

describeDb('Phase 4 — navigation as data (§8): GET /me/navigation, bootstrap navigation', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('Org Admin sees the org menu (filtered by permission + module), nothing on the manager surface', async () => {
    const T = await seedTestTenant(h, 'NAV');
    const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const nav = (await h.http().get(`${api}/me/navigation`).query({ surface: 'WEB_ORG' }).set(a.headers).expect(200))
      .body.data as Item[];
    expect(nav.length).toBeGreaterThan(0);
    const all = keys(nav);
    expect(all.length).toBeGreaterThan(3);
    for (const g of nav) expect(g.route !== null || g.children.length > 0).toBe(true);
    expect(nav[0]).toEqual(
      expect.objectContaining({ key: expect.any(String), labels: expect.any(Object), order: expect.any(Number) }),
    );
    const mgr = (
      await h.http().get(`${api}/me/navigation`).query({ surface: 'WEB_MANAGER' }).set(a.headers).expect(200)
    ).body.data;
    expect(mgr).toEqual([]);
    const bad = await h.http().get(`${api}/me/navigation`).query({ surface: 'NOPE' }).set(a.headers);
    expect(bad.status).toBe(400);
    await h.http().get(`${api}/me/navigation`).query({ surface: 'WEB_ORG' }).expect(401);
  });

  it('manager sees the manager menu; module switched off hides its items', async () => {
    const T = await seedTestTenant(h, 'NAVM');
    const m = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
    const full = keys(
      (await h.http().get(`${api}/me/navigation`).query({ surface: 'WEB_MANAGER' }).set(m.headers).expect(200)).body
        .data as Item[],
    );
    expect(full.length).toBeGreaterThan(0);
    const S = await seedTestTenant(h, 'NAVS', { planKey: 'STARTER' });
    const ms = await webLogin(h, S.code, '9876543211', DEMO_PASSWORD);
    const starter = (
      await h.http().get(`${api}/me/navigation`).query({ surface: 'WEB_MANAGER' }).set(ms.headers).expect(200)
    ).body.data as Item[];
    const flat = (items: Item[]): Item[] => items.flatMap((i) => [i, ...flat(i.children)]);
    for (const i of flat(starter)) expect(i.moduleKey).not.toBe('gps_tracking');
    expect(keys(starter).length).toBeLessThanOrEqual(full.length);
  });

  it('mobile bootstrap carries navigation { tabs ≤ 4, drawer }; field user sees Today + Outlets via any-of', async () => {
    const T = await seedTestTenant(h, 'NAVB');
    const s = await login(h, T.code);
    const b = (await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data;
    expect(b.navigation.tabs.map((i: Item) => i.key)).toEqual(['home', 'today', 'outlets', 'sync']);
    expect(b.navigation.drawer.map((i: Item) => i.key)).toEqual(
      expect.arrayContaining(['profile', 'attendance', 'logout']),
    );
    const same = (
      await h.http().get(`${api}/me/navigation`).query({ surface: 'MOBILE_TAB' }).set(s.headers).expect(200)
    ).body.data as Item[];
    expect(same.map((i) => i.key)).toEqual(['home', 'today', 'outlets', 'sync']);
  });
});
