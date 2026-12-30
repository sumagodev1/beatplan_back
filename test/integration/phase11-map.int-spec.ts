import { randomUUID } from 'node:crypto';
import { addFixViewer, FIX, grantFix } from '../fixtures/kpi-fix.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import {
  createHarness,
  DEMO_PASSWORD,
  login,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Point = {
  id: string;
  lat: number;
  lng: number;
  title: string;
  at?: string;
  state?: string;
  stateLabel?: string;
  link: { kind: string; id: string };
};
type Layer = {
  layer: string;
  total: number;
  points?: Point[];
  clusters?: { lat: number; lng: number; count: number }[];
  shapes?: { id: string; kind: string }[];
  paths?: { id: string; stops: { id: string }[] }[];
  withoutPosition: { count: number; items: { id: string }[] };
};
type MapAnswer = { date: string; layers: Layer[]; omitted: { layer: string; reason: string }[] };

const DAY = FIX.from;
/** Customers of KPI-FIX get positions around Nashik; the visits of the day check in 0.01° away. */
const BASE = { lat: 20, lng: 73.8 };
const BOX = '73,19,75,21';

/**
 * PHASE11_CONTRACT §7.2 (B9, tests §11.2): layers with their own key and module, clusters above 2 000 points, completed
 * visits at the check-in only by the §2.8b rule and logged, at the customer the same way with or without a hidden
 * position, scope of managers and employees, tenant isolation. No map key anywhere (Google Roads off, P11-MAP7).
 */
describeDb('Phase 11 B9 — map (§7.2)', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  const customers: Record<string, { lat: number; lng: number }> = {};
  let visitsOfDay: { id: string; userId: string; customerId: string }[] = [];
  let noCheckIn = '';
  let adminId = '';

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KMP');
    const all = await h.owner.customer.findMany({
      where: { tenantId: o.tenantId, deletedAt: null },
      orderBy: { name: 'asc' },
    });
    for (const [n, c] of all.entries()) {
      if (c.name === 'u1') continue; // one without a position
      const at = { lat: BASE.lat + n * 0.001, lng: BASE.lng + n * 0.001 };
      customers[c.id] = at;
      await h.owner.customer.update({ where: { id: c.id }, data: at });
    }
    visitsOfDay = (
      await h.owner.visit.findMany({
        where: { tenantId: o.tenantId, plannedDate: D(DAY), status: { not: 'PLANNED' } },
        orderBy: { id: 'asc' },
      })
    ).map((v) => ({ id: v.id, userId: v.userId, customerId: v.customerId }));
    expect(new Set(visitsOfDay.map((v) => v.userId)).size).toBeGreaterThan(1);
    // every visit of the day checked in, except the first one of A: no position at all
    noCheckIn = visitsOfDay.find((v) => v.userId === o.f.users.A)!.id;
    for (const v of visitsOfDay)
      if (v.id !== noCheckIn)
        await h.owner.visit.update({
          where: { id: v.id },
          data: { checkInLat: customers[v.customerId]!.lat + 0.01, checkInLng: customers[v.customerId]!.lng + 0.01 },
        });
    admin = await o.start();
    adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: o.tenantId, email: o.f.T.adminEmail } })).id;
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const get = (s: WebSession, query: Record<string, string>) =>
    h.http().get('/api/v1/insights/map').query(query).set(s.headers);
  const map = async (s: WebSession, query: Record<string, string>): Promise<MapAnswer> => {
    const r = await get(s, { bbox: BOX, date: DAY, ...query });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as MapAnswer;
  };
  const layer = (m: MapAnswer, key: string) => m.layers.find((l) => l.layer === key)!;
  const audits = (actor: string) =>
    h.owner.locationAccessAudit.findMany({
      where: { tenantId: o.tenantId, actorUserId: actor },
      orderBy: { at: 'asc' },
    });

  it('every layer for an administrator; customers in the box as points, the one without a position in the list', async () => {
    const m = await map(admin, {});
    expect(m.omitted).toEqual([]);
    expect(m.layers.map((l) => l.layer)).toEqual([
      'customers',
      'visits_planned',
      'visits_completed',
      'visits_pending',
      'territories',
      'beats',
      'geofences',
    ]);
    const c = layer(m, 'customers');
    expect(c.total).toBe(Object.keys(customers).length);
    expect(c.points!.map((p) => p.id).sort()).toEqual(Object.keys(customers).sort());
    expect(c.withoutPosition.count).toBe(1);
    // a box with none of them: nothing drawn, the one without a position still listed
    const away = await map(admin, { bbox: '10,10,11,11', layers: 'customers' });
    expect(layer(away, 'customers')).toMatchObject({ total: 0, points: [], withoutPosition: { count: 1 } });
  });

  it('completed visits: at the check-in by the §2.8b rule, logged once; at the customer with no position', async () => {
    const m = await map(admin, { layers: 'visits_completed' });
    const done = layer(m, 'visits_completed');
    expect(done.points!.map((p) => p.id).sort()).toEqual(visitsOfDay.map((v) => v.id).sort());
    for (const v of visitsOfDay) {
      const p = done.points!.find((x) => x.id === v.id)!;
      const home = customers[v.customerId]!;
      if (v.id === noCheckIn) expect(p).toMatchObject({ at: 'CUSTOMER', lat: home.lat, lng: home.lng });
      else expect(p).toMatchObject({ at: 'CHECK_IN', lat: home.lat + 0.01, lng: home.lng + 0.01 });
    }
    // the state in words where the organization names it (workflow state of the visit), never the code alone
    const named = await h.owner.$queryRaw<{ code: string; en: string | null }[]>`
      SELECT s ->> 'code' AS code, s -> 'labels' ->> 'en' AS en
        FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
       WHERE wd.tenant_id = ${o.tenantId}::uuid AND wd.key = 'visit'`;
    for (const p of done.points!) {
      const en = named.find((n) => n.code === p.state)?.en;
      expect(p.stateLabel).toBe(en ?? undefined);
    }
    // the people whose check-in positions were drawn (the visit without a position shows none)
    const people = [...new Set(visitsOfDay.filter((v) => v.id !== noCheckIn).map((v) => v.userId))].sort();
    const ofDay = async () =>
      (await audits(adminId)).filter((a) => a.kind === 'VISIT_DETAIL' && a.rangeFrom?.getTime() === D(DAY).getTime());
    const whom = (rows: Awaited<ReturnType<typeof ofDay>>) =>
      rows.flatMap((r) => (r.subjectUserIds.length ? r.subjectUserIds : r.subjectUserId ? [r.subjectUserId] : []));
    // new rows are found by their id, never by their place in the order of `at`: the test's clock is frozen
    // (figureOrg), so rows written in one test share the same `at` and their order among each other is not defined
    const show = (rows: Awaited<ReturnType<typeof ofDay>>) =>
      JSON.stringify(rows.map((r) => ({ id: r.id, at: r.at, subjects: r.subjects, ids: r.subjectUserIds, ip: r.ip })));
    const newSince = async (before: Awaited<ReturnType<typeof ofDay>>) => {
      const known = new Set(before.map((r) => r.id));
      const all = await ofDay();
      return { added: all.filter((r) => !known.has(r.id)), all };
    };
    const rows = await ofDay();
    // P11-B9-8: within the window each person of the day once (also over the earlier looks of this caller)
    expect([...whom(rows)].sort()).toEqual(people);
    expect(rows.reduce((n, r) => n + r.subjects, 0)).toBe(people.length);
    expect(rows.every((r) => r.rangeTo?.getTime() === D(DAY).getTime())).toBe(true);
    // looking again within the window adds no row
    await map(admin, { layers: 'visits_completed' });
    expect(await ofDay()).toHaveLength(rows.length);
    // a person not logged yet in the window: a row with that person only
    const [first, ...rest] = people;
    await h.owner
      .$executeRaw`UPDATE location_access_audit SET subject_user_ids = array_remove(subject_user_ids, ${first}::uuid),
        subject_user_id = NULLIF(subject_user_id, ${first}::uuid) WHERE actor_user_id = ${adminId}::uuid`;
    let before = await ofDay();
    await map(admin, { layers: 'visits_completed' });
    let { added, all } = await newSince(before);
    expect(added, show(all)).toHaveLength(1);
    // a row of the map always carries its list, also for one person (the opening of one visit carries none)
    expect(added[0]).toMatchObject({ subjectUserId: first, subjects: 1, subjectUserIds: [first] });
    void rest;
    // after the window: everybody again, one row
    await h.owner
      .$executeRaw`UPDATE location_access_audit SET at = at - interval '11 minutes' WHERE actor_user_id = ${adminId}::uuid`;
    before = await ofDay();
    await map(admin, { layers: 'visits_completed' });
    ({ added, all } = await newSince(before));
    expect(added, show(all)).toHaveLength(1);
    expect(added[0]!.subjects, show(all)).toBe(people.length);
    // another address or channel within the window: a row of its own
    await h.owner
      .$executeRaw`UPDATE location_access_audit SET ip = '203.0.113.9' WHERE actor_user_id = ${adminId}::uuid`;
    before = await ofDay();
    await map(admin, { layers: 'visits_completed' });
    ({ added, all } = await newSince(before));
    expect(added, show(all)).toMatchObject([{ subjects: people.length }]);
    await h.owner
      .$executeRaw`UPDATE location_access_audit SET channel = 'OTHER' WHERE actor_user_id = ${adminId}::uuid AND channel IS DISTINCT FROM 'OTHER'`;
    before = await ofDay();
    await map(admin, { layers: 'visits_completed' });
    ({ added, all } = await newSince(before));
    expect(added, show(all)).toMatchObject([{ subjects: people.length }]);
    // only rows of the map count: the opening of a single visit of each person (same address and channel) does not
    const last = added[0]!;
    await h.owner
      .$executeRaw`UPDATE location_access_audit SET at = at - interval '11 minutes' WHERE actor_user_id = ${adminId}::uuid`;
    for (const u of people)
      await h.owner.locationAccessAudit.create({
        data: {
          tenantId: o.tenantId,
          actorUserId: adminId,
          subjectUserId: u,
          kind: 'VISIT_DETAIL',
          rangeFrom: D(DAY),
          rangeTo: D(DAY),
          ip: last.ip,
          channel: last.channel,
        },
      });
    before = await ofDay();
    await map(admin, { layers: 'visits_completed' });
    ({ added, all } = await newSince(before));
    expect(added, show(all)).toMatchObject([{ subjects: people.length }]);
  });

  it('without gps.timeline.view: every visit at its customer, a hidden position looks exactly like none; nothing logged', async () => {
    const lead = await addFixViewer(h, o.f, {
      name: 'map-lead',
      mobile: '9100008801',
      places: [['ORG_REPORTING', o.f.nodes.north]],
      grants: [
        { scope: 'REPORTING_SUBTREE', keys: ['portal.org.access', 'visit.record.view', 'customer.record.view'] },
      ],
    });
    const s = await webLogin(h, o.f.T.code, '9100008801', DEMO_PASSWORD);
    const m = await map(s, { layers: 'visits_completed,customers,beats' });
    expect(m.omitted).toEqual([{ layer: 'beats', reason: 'PERMISSION' }]);
    const done = layer(m, 'visits_completed');
    expect(done.points!.length).toBeGreaterThan(0);
    const keys = (p: Point) => Object.keys(p).sort().join(',');
    const shapes = new Set(done.points!.map(keys));
    expect(shapes.size).toBe(1);
    for (const p of done.points!) {
      const v = visitsOfDay.find((x) => x.id === p.id)!;
      expect(p).toMatchObject({ at: 'CUSTOMER', ...customers[v.customerId]! });
    }
    expect(done.points!.find((p) => p.id === noCheckIn)).toBeDefined();
    expect(await audits(lead)).toEqual([]);
  });

  it('scope: a manager of North sees North’s people and customers; South and its person are 404', async () => {
    await addFixViewer(h, o.f, {
      name: 'map-north',
      mobile: '9100008802',
      places: [['ORG_REPORTING', o.f.nodes.north]],
      grants: [
        {
          scope: 'REPORTING_SUBTREE',
          keys: ['portal.org.access', 'visit.record.view', 'customer.record.view', 'gps.timeline.view'],
        },
      ],
    });
    const s = await webLogin(h, o.f.T.code, '9100008802', DEMO_PASSWORD);
    expect((await get(s, { bbox: BOX, nodeId: o.f.nodes.south, layers: 'customers' })).status).toBe(404);
    // somebody placed in South all along (C moves there only in the fixture's week)
    const southern = await addFixViewer(h, o.f, {
      name: 'map-south',
      mobile: '9100008803',
      places: [['ORG_REPORTING', o.f.nodes.south]],
      grants: [],
    });
    expect((await get(s, { bbox: BOX, userId: southern, layers: 'customers' })).status).toBe(404);
    // a customer of that person, and one of a territory outside: never on North's map
    const theirs = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId: o.tenantId,
        name: 'Southern shop',
        lat: BASE.lat,
        lng: BASE.lng,
        assignedUserId: southern,
      },
    });
    const mine = await map(s, { nodeId: o.f.nodes.north, layers: 'customers,visits_completed' });
    const ids = layer(mine, 'customers').points!.map((p) => p.id);
    expect(ids).not.toContain(theirs.id);
    expect(ids.length).toBeGreaterThan(0);
    const all = await map(s, { layers: 'customers' });
    expect(layer(all, 'customers').points!.map((p) => p.id)).not.toContain(theirs.id);
    const visits = layer(mine, 'visits_completed').points!;
    expect(visits.length).toBeGreaterThan(0);
    // a person narrows to that person's objects
    const a = await map(s, { userId: o.f.users.A, layers: 'visits_completed' });
    expect(
      layer(a, 'visits_completed')
        .points!.map((p) => p.id)
        .sort(),
    ).toEqual(
      visitsOfDay
        .filter((v) => v.userId === o.f.users.A)
        .map((v) => v.id)
        .sort(),
    );
  });

  it('an employee: only own objects, own check-ins without the gps key and without a log row', async () => {
    await grantFix(h, o.f, o.f.users.B, [
      {
        scope: 'OWN',
        keys: ['portal.org.access', 'portal.mobile.access', 'visit.record.view', 'customer.record.view'],
      },
    ]);
    const s = await webLogin(h, o.f.T.code, '9000000020', DEMO_PASSWORD);
    const m = await map(s, { layers: 'visits_completed,customers' });
    const done = layer(m, 'visits_completed').points!;
    const own = visitsOfDay.filter((v) => v.userId === o.f.users.B);
    expect(done.map((p) => p.id).sort()).toEqual(own.map((v) => v.id).sort());
    for (const p of done) expect(p.at).toBe('CHECK_IN');
    expect(await audits(o.f.users.B)).toEqual([]);
    expect((await get(s, { bbox: BOX, userId: o.f.users.A, layers: 'customers' })).status).toBe(404);
    // the phone: the same answer on /mobile/map, and the calendar of the same person on /mobile/calendar
    const phone = await login(h, o.f.T.code, '9000000020');
    const m2 = await h
      .http()
      .get('/api/v1/mobile/map')
      .query({ bbox: BOX, date: DAY, layers: 'visits_completed,customers' })
      .set(phone.headers);
    expect(m2.status, JSON.stringify(m2.body)).toBe(200);
    expect(m2.body.data).toEqual(m);
    const cal = await h
      .http()
      .get('/api/v1/mobile/calendar')
      .query({ from: DAY, to: DAY, mine: '1', layers: 'completed_visits' })
      .set(phone.headers);
    expect(cal.status, JSON.stringify(cal.body)).toBe(200);
    expect(cal.body.data.days[0].cells[0].count).toBe(String(own.length));
    // and not the web route with a phone's token, nor the phone route with the web's
    expect((await h.http().get('/api/v1/insights/map').query({ bbox: BOX }).set(phone.headers)).status).toBe(403);
    expect((await h.http().get('/api/v1/mobile/map').query({ bbox: BOX }).set(s.headers)).status).toBe(403);
  });

  it('a module switched off leaves its layers out (MODULE), the others still answer', async () => {
    const off = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: o.tenantId, featureKey: 'beat_planning', enabled: false },
    });
    const bump = () =>
      h.owner.tenant.update({ where: { id: o.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await bump();
    try {
      const m = await map(admin, { layers: 'customers,visits_planned,beats' });
      expect(m.layers.map((l) => l.layer)).toEqual(['customers']);
      expect(m.omitted).toEqual([
        { layer: 'visits_planned', reason: 'MODULE' },
        { layer: 'beats', reason: 'MODULE' },
      ]);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: off.id } });
      await bump();
    }
  });

  it('shapes: territories and geofences in the box, beats as their customers in order', async () => {
    const square = (lat: number, lng: number) => ({
      type: 'Polygon',
      coordinates: [
        [
          [lng, lat],
          [lng + 0.1, lat],
          [lng + 0.1, lat + 0.1],
          [lng, lat + 0.1],
          [lng, lat],
        ],
      ],
    });
    await h.owner.territoryBoundary.create({
      data: {
        tenantId: o.tenantId,
        nodeId: o.f.nodes.t1,
        geometry: square(BASE.lat, BASE.lng),
        source: 'DRAWN',
        vertexCount: 5,
        areaKm2: 110,
        minLat: BASE.lat,
        minLng: BASE.lng,
        maxLat: BASE.lat + 0.1,
        maxLng: BASE.lng + 0.1,
      },
    });
    const fence = await h.owner.geofence.create({
      data: {
        tenantId: o.tenantId,
        code: 'MAPG1',
        name: 'Depot',
        shape: 'CIRCLE',
        centerLat: BASE.lat,
        centerLng: BASE.lng,
        radiusM: 200,
        minLat: BASE.lat - 0.002,
        minLng: BASE.lng - 0.002,
        maxLat: BASE.lat + 0.002,
        maxLng: BASE.lng + 0.002,
      },
    });
    const [c1, c2] = Object.keys(customers);
    const beat = await h.owner.beat.create({ data: { tenantId: o.tenantId, code: 'MAPB1', name: 'Map beat' } });
    await h.owner.beatCustomer.createMany({
      data: [
        { tenantId: o.tenantId, beatId: beat.id, customerId: c2!, sequence: 1 },
        { tenantId: o.tenantId, beatId: beat.id, customerId: c1!, sequence: 2 },
      ],
    });
    const empty = await h.owner.beat.create({ data: { tenantId: o.tenantId, code: 'MAPB2', name: 'Empty beat' } });
    const m = await map(admin, { layers: 'territories,geofences,beats' });
    expect(layer(m, 'territories').shapes!.map((x) => [x.id, x.kind])).toContainEqual([o.f.nodes.t1, 'POLYGON']);
    expect(layer(m, 'geofences').shapes).toEqual([
      expect.objectContaining({ id: fence.id, kind: 'CIRCLE', center: { lat: BASE.lat, lng: BASE.lng }, radiusM: 200 }),
    ]);
    const beats = layer(m, 'beats');
    expect(beats.paths!.find((p) => p.id === beat.id)!.stops.map((s) => s.id)).toEqual([c2, c1]);
    expect(beats.withoutPosition.items.map((i) => i.id)).toContain(empty.id);
    const away = await map(admin, { bbox: '10,10,11,11', layers: 'territories,geofences,beats' });
    expect(away.layers.map((l) => l.total)).toEqual([0, 0, 0]);
  });

  it('above 2 000 objects in the box: grid clusters whose counts add up to the total, no points', async () => {
    const n = 2050;
    await h.owner.customer.createMany({
      data: Array.from({ length: n }, (_, i) => ({
        id: randomUUID(),
        tenantId: o.tenantId,
        name: `Crowd ${i}`,
        lat: 18 + (i % 50) * 0.001,
        lng: 74 + Math.floor(i / 50) * 0.001,
        assignedUserId: o.f.users.A,
      })),
    });
    const m = await map(admin, { bbox: '73.9,17.9,74.2,18.2', layers: 'customers' });
    const c = layer(m, 'customers');
    expect(c.total).toBe(n);
    expect(c.points).toBeUndefined();
    expect(c.clusters!.reduce((a, x) => a + x.count, 0)).toBe(n);
    expect(c.clusters!.length).toBeGreaterThan(1);
    // a smaller box under the limit: points again
    const small = await map(admin, { bbox: '73.9,17.9,74.0049,18.2', layers: 'customers' });
    expect(layer(small, 'customers').points!.length).toBe(layer(small, 'customers').total);
    expect(layer(small, 'customers').total).toBeLessThanOrEqual(2000);
  });

  it('spread over the whole box: never more than 2 000 clusters (grid 44 × 44)', async () => {
    const side = 46;
    await h.owner.customer.createMany({
      data: Array.from({ length: side * side }, (_, i) => ({
        id: randomUUID(),
        tenantId: o.tenantId,
        name: `Spread ${i}`,
        lat: 30 + (Math.floor(i / side) / side) * 0.999,
        lng: 80 + ((i % side) / side) * 0.999,
        assignedUserId: o.f.users.A,
      })),
    });
    const c = layer(await map(admin, { bbox: '80,30,81,31', layers: 'customers' }), 'customers');
    expect(c.total).toBe(side * side);
    expect(c.clusters!.length).toBeLessThanOrEqual(2000);
    expect(c.clusters!.reduce((a, x) => a + x.count, 0)).toBe(side * side);
    // without a box: the grid spans the extent of what is placed, read once (review of a9228f67: no ANALYZE after the
    // rows were added, so the planner may guess few rows)
    const t0 = performance.now();
    const r = await get(admin, { date: DAY, layers: 'customers' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const all = layer(r.body.data as MapAnswer, 'customers');
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(all.total).toBeGreaterThan(2000);
    expect(all.points).toBeUndefined();
    expect(all.clusters!.length).toBeLessThanOrEqual(2000);
    expect(all.clusters!.reduce((a, x) => a + x.count, 0)).toBe(all.total);
  });

  it('rules of the request: a bad box, a node and a person together, an unknown layer → 400', async () => {
    expect((await get(admin, { bbox: '75,19,73,21' })).status).toBe(400);
    expect((await get(admin, { bbox: '73,19,75,95' })).status).toBe(400);
    expect((await get(admin, { bbox: 'x' })).status).toBe(400);
    expect((await get(admin, { bbox: BOX, nodeId: o.f.nodes.north, userId: o.f.users.A })).status).toBe(400);
    expect((await get(admin, { bbox: BOX, layers: 'customers,roads' })).status).toBe(400);
  });

  it('tenant isolation: another organization’s person or node is 404; its own map holds nothing of ours', async () => {
    const T = await seedTestTenant(h, 'KMX');
    const other = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    expect((await get(other, { bbox: BOX, userId: o.f.users.A })).status).toBe(404);
    expect((await get(other, { bbox: BOX, nodeId: o.f.nodes.north })).status).toBe(404);
    const r = await get(other, { bbox: BOX, date: DAY });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ids = JSON.stringify(r.body.data);
    for (const id of [...Object.keys(customers), ...visitsOfDay.map((v) => v.id), o.f.nodes.t1])
      expect(ids).not.toContain(id);
  });
});
