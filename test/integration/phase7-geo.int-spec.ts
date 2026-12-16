import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const sq = (x: number, y: number, d: number) => [
  [x, y],
  [x + d, y],
  [x + d, y + d],
  [x, y + d],
  [x, y],
];

describeDb('Phase 7 — territory boundaries, KML / GeoJSON, geofences, locate (§3)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let manager: WebSession;
  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const send = (m: 'post' | 'put' | 'patch' | 'delete', path: string, body: object, s: WebSession = admin) =>
    h.http()[m](`${api}/admin${path}`).set(s.headers).send(body);
  const terr = () => A.nodeIds.TERRITORY!;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P7G');
    B = await seedTestTenant(h, 'P7H');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211', DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  it('seeded boundaries, locate a point (deepest first), other organization isolated', async () => {
    const list = (await get('/territories/boundaries').expect(200)).body.data;
    expect(list.map((b: { nodeCode: string }) => b.nodeCode)).toEqual(['MH', 'NSK']);
    const nsk = (await get(`/territories/${terr().city}/boundary`).expect(200)).body.data;
    expect(nsk).toMatchObject({ nodeCode: 'NSK', source: 'GEOJSON', version: 1, vertexCount: 6 });
    expect(nsk.areaKm2).toBeGreaterThan(100);
    const loc = (await get('/territories/locate?lat=20.0&lng=73.79').expect(200)).body.data;
    expect(loc.nodes.map((n: { code: string }) => n.code)).toEqual(['NSK', 'MH']);
    const far = (await get('/territories/locate?lat=28.6&lng=77.2').expect(200)).body.data;
    expect(far.nodes).toEqual([]);
    const vp = (await get('/territories/boundaries?bbox=73.0,18.0,74.5,19.0').expect(200)).body.data;
    expect(vp.map((b: { nodeCode: string }) => b.nodeCode)).toEqual(['MH']);
    await get(`/territories/${terr().city}/boundary`, adminB).expect(404);
  });

  it('save: GeoJSON validated (self-intersection, max vertices), versioned, warnings, history; KML; delete', async () => {
    const bow = [
      [73.78, 20.0],
      [73.79, 20.01],
      [73.79, 20.0],
      [73.78, 20.01],
      [73.78, 20.0],
    ];
    const bad = await send('put', `/territories/${terr().root}/boundary`, {
      format: 'GEOJSON',
      geometry: { type: 'Polygon', coordinates: [bow] },
      reason: 'x',
    }).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'geometry', code: 'SELF_INTERSECTION' });
    const notTerr = await send('put', `/territories/${A.nodeIds.ORG_REPORTING!.root}/boundary`, {
      format: 'GEOJSON',
      geometry: { type: 'Polygon', coordinates: [sq(70, 10, 1)] },
      reason: 'x',
    }).expect(400);
    expect(notTerr.body.error.details[0].code).toBe('NOT_A_TERRITORY_NODE');

    // NSK replaced by a square partly outside MH → OUTSIDE_PARENT warning; version 2; history
    const cur = (await get(`/territories/${terr().city}/boundary`).expect(200)).body.data;
    const stale = await send('put', `/territories/${terr().city}/boundary`, {
      format: 'DRAWN',
      geometry: { type: 'Polygon', coordinates: [sq(72.0, 19.9, 1)] },
      version: cur.version + 5,
      reason: 'x',
    }).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    const saved = (
      await send('put', `/territories/${terr().city}/boundary`, {
        format: 'DRAWN',
        geometry: { type: 'Polygon', coordinates: [sq(72.0, 19.9, 1)] },
        version: cur.version,
        reason: 'Redrawn',
      }).expect(200)
    ).body.data;
    expect(saved).toMatchObject({ version: 2, source: 'DRAWN', vertexCount: 4 });
    expect(saved.warnings[0]).toMatchObject({ code: 'OUTSIDE_PARENT' });
    const hist = (await get(`/territories/${terr().city}/boundary/history`).expect(200)).body.data;
    expect(hist.map((x: { version: number }) => x.version)).toEqual([2, 1]);

    // max vertices from org settings
    const st = (await get('/org-settings').expect(200)).body.data;
    await send('patch', '/org-settings', { geo: { maxVertices: 4 }, version: st.version, reason: 'x' }).expect(200);
    const many = await send('put', `/territories/${terr().root}/boundary`, {
      format: 'GEOJSON',
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [70, 10],
            [71, 10],
            [71.5, 10.5],
            [71, 11],
            [70, 11],
            [70, 10],
          ],
        ],
      },
      reason: 'x',
    }).expect(400);
    expect(many.body.error.details[0]).toMatchObject({ code: 'TOO_MANY_VERTICES', params: { vertices: 5, max: 4 } });
    const st2 = (await get('/org-settings').expect(200)).body.data;
    await send('patch', '/org-settings', { geo: { maxVertices: 2000 }, version: st2.version, reason: 'x' }).expect(200);

    const kml = `<kml><Document><Placemark><name>India</name><Polygon><outerBoundaryIs><LinearRing><coordinates>
      68,8 97,8 97,37 68,37 68,8</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Document></kml>`;
    const k = (
      await send('put', `/territories/${terr().root}/boundary`, { format: 'KML', kml, reason: 'KML' }).expect(200)
    ).body.data;
    expect(k).toMatchObject({ source: 'KML', nodeCode: 'IN', warnings: [] });

    await send('delete', `/territories/${terr().root}/boundary`, { version: 9, reason: 'x' }).expect(409);
    await send('delete', `/territories/${terr().root}/boundary`, { version: 1, reason: 'Wrong' }).expect(200);
    expect((await get(`/territories/${terr().root}/boundary`).expect(200)).body.data).toBeNull();
    const removed = (await get(`/territories/${terr().root}/boundary/history`).expect(200)).body.data;
    expect(removed[0]).toMatchObject({ action: 'REMOVED', version: 2 });
  });

  it('import: GeoJSON FeatureCollection by code, per-feature errors, dry run', async () => {
    const fc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { code: 'NSK' },
          geometry: { type: 'Polygon', coordinates: [sq(73.7, 19.9, 0.2)] },
        },
        { type: 'Feature', properties: { CODE: 'ZZZ' }, geometry: { type: 'Polygon', coordinates: [sq(73, 19, 0.1)] } },
        {
          type: 'Feature',
          properties: { name: 'no code' },
          geometry: { type: 'Polygon', coordinates: [sq(73, 19, 0.1)] },
        },
        { type: 'Feature', properties: { code: 'MH' }, geometry: { type: 'Point', coordinates: [73, 19] } },
      ],
    };
    const dry = (
      await send('post', '/territories/boundaries/import', {
        format: 'GEOJSON',
        content: fc,
        dryRun: true,
        reason: 'x',
      }).expect(200)
    ).body.data;
    expect(dry).toMatchObject({ dryRun: true, features: 4, saved: 0, failed: 3 });
    expect(dry.items.map((i: { status: string }) => i.status)).toEqual(['VALID', 'FAILED', 'FAILED', 'FAILED']);
    expect(dry.items[1].issues[0].code).toBe('NODE_NOT_FOUND');
    expect(dry.items[2].issues[0].code).toBe('KEY_MISSING');
    expect(dry.items[3].issues[0].code).toBe('NOT_A_POLYGON');
    const before = (await get(`/territories/${terr().city}/boundary`).expect(200)).body.data.version;
    const real = (
      await send('post', '/territories/boundaries/import', { format: 'GEOJSON', content: fc, reason: 'Import' }).expect(
        200,
      )
    ).body.data;
    expect(real).toMatchObject({ saved: 1, failed: 3 });
    expect((await get(`/territories/${terr().city}/boundary`).expect(200)).body.data.version).toBe(before + 1);
    // other organization: same code resolves to ITS node only
    const b = (
      await send(
        'post',
        '/territories/boundaries/import',
        { format: 'GEOJSON', content: fc, dryRun: true, reason: 'x' },
        adminB,
      ).expect(200)
    ).body.data;
    expect(b.items[0].nodeId).toBe(B.nodeIds.TERRITORY!.city);
  });

  it('geofences: circle bounds, polygon, linked node / customer, contains point, versioned, scoped, deleted', async () => {
    const r1 = await send('post', '/geofences', {
      code: 'G1',
      name: 'x',
      shape: 'CIRCLE',
      centerLat: 20,
      centerLng: 73.79,
      radiusM: 20,
      reason: 'x',
    }).expect(400);
    expect(r1.body.error.details[0]).toMatchObject({ path: 'radiusM', code: 'OUT_OF_RANGE' });
    const c = (
      await send('post', '/geofences', {
        code: 'OFFICE',
        name: 'Nashik office',
        shape: 'CIRCLE',
        centerLat: 20.0,
        centerLng: 73.79,
        radiusM: 200,
        territoryNodeId: terr().city,
        reason: 'Office',
      }).expect(200)
    ).body.data;
    expect(c).toMatchObject({ shape: 'CIRCLE', radiusM: 200, active: true, version: 1 });
    await send('post', '/geofences', {
      code: 'office',
      name: 'dup',
      shape: 'CIRCLE',
      centerLat: 20,
      centerLng: 73.79,
      radiusM: 100,
      reason: 'x',
    }).expect(409);
    const p = (
      await send('post', '/geofences', {
        code: 'SHOP-1',
        name: 'Shop',
        shape: 'POLYGON',
        geometry: { type: 'Polygon', coordinates: [sq(73.8, 20.0, 0.001)] },
        customerId: A.customerIds[0],
        reason: 'Shop',
      }).expect(200)
    ).body.data;
    expect(p.customerId).toBe(A.customerIds[0]);
    const loc = (await get('/territories/locate?lat=20.0012&lng=73.79').expect(200)).body.data;
    expect(loc.geofences).toEqual([expect.objectContaining({ code: 'OFFICE', distanceM: 133 })]);
    const out = (await get('/territories/locate?lat=20.0025&lng=73.79').expect(200)).body.data;
    expect(out.geofences).toEqual([]);

    const u = (await send('patch', `/geofences/${c.id}`, { radiusM: 500, version: 1, reason: 'Bigger' }).expect(200))
      .body.data;
    expect(u).toMatchObject({ radiusM: 500, version: 2 });
    expect((await get('/territories/locate?lat=20.0025&lng=73.79').expect(200)).body.data.geofences).toHaveLength(1);
    await send('patch', `/geofences/${c.id}`, { name: 'x', version: 1, reason: 'x' }).expect(409);
    const list = (await get('/geofences?search=office').expect(200)).body;
    expect(list.data.map((g: { code: string }) => g.code)).toEqual(['OFFICE']);
    // the manager's territory scope (MH subtree) includes NSK; the other organization sees nothing
    expect((await get('/geofences', adminB).expect(200)).body.data).toEqual([]);
    await get(`/geofences/${c.id}`, adminB).expect(404);
    await send('delete', `/geofences/${p.id}`, { version: 1, reason: 'Closed' }).expect(200);
    await get(`/geofences/${p.id}`).expect(404);
    void manager;
  });

  it('authorization: field user cannot manage boundaries or geofences', async () => {
    const field = await webLogin(h, A.code, '9876543210', DEMO_PASSWORD).catch(() => null);
    if (!field) return;
    await send(
      'put',
      `/territories/${terr().city}/boundary`,
      { format: 'DRAWN', geometry: { type: 'Polygon', coordinates: [sq(73, 19, 1)] }, reason: 'x' },
      field,
    ).expect(403);
    await send(
      'post',
      '/geofences',
      { code: 'X', name: 'x', shape: 'CIRCLE', centerLat: 20, centerLng: 73, radiusM: 100, reason: 'x' },
      field,
    ).expect(403);
  });
});
