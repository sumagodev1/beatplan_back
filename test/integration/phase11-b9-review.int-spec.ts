import { randomUUID } from 'node:crypto';
import { dueWithinSql } from '../../src/insights/calendar/calendar-layers.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { addFixViewer, FIX } from '../fixtures/kpi-fix.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const DAY = FIX.from;
const ALL = ['portal.org.access', 'portal.mobile.access'];
const VIEW = ['visit.record.view', 'customer.record.view', 'plan.record.view', 'task.record.view', 'att.record.view'];
const MAPK = ['territory.node.view', 'beat.record.view', 'geofence.record.view'];
/** The day GX moves from North to South (P11-C63 cases). */
const MOVE = '2027-01-07';

type MapBody = {
  layers: {
    layer: string;
    total: number;
    truncated?: true;
    stopsHidden?: true;
    points?: { id: string }[];
    shapes?: unknown[];
    paths?: { id: string; stops: unknown[] }[];
    withoutPosition: { count: number };
  }[];
};

/**
 * Review of B9 e5ba368 (a9228f67e13130443, a27d68e23d423147e; P11-C63): the structure of the map's day, `mixed` by who
 * stood in the node, hiddenPeople of a node's calendar, a team's beat by membership on the day, the true total above
 * 2 000 shapes, beats without the customers' key; an existing id looks like an unknown one without key or scope (S1),
 * nodes and people accepted exactly when the filter options offer them (S2); nothing outside the scope in any layer.
 */
describeDb('Phase 11 B9 — review (P11-C63, S1, S2, L1, L2)', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  const S: Record<string, WebSession> = {};
  const uid: Record<string, string> = {};
  let away = '';
  let gx = '';
  let moved = '';
  let left = '';
  const visit: Record<string, string> = {};
  let theirs: string[] = [];

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'RB9');
    const t = o.tenantId;
    let i = 0;
    for (const c of await h.owner.customer.findMany({ where: { tenantId: t }, orderBy: { name: 'asc' } }))
      await h.owner.customer.update({ where: { id: c.id }, data: { lat: 20 + i * 0.001, lng: 73.8 + i++ * 0.001 } });
    away = await addFixViewer(h, o.f, {
      name: 'south-person',
      mobile: '9100007700',
      places: [
        ['ORG_REPORTING', o.f.nodes.south],
        ['TERRITORY', o.f.nodes.t1],
      ],
      grants: [],
    });
    const day = await h.owner.visit.findMany({
      where: { tenantId: t, plannedDate: D(DAY), status: { not: 'PLANNED' }, deletedAt: null },
      orderBy: { id: 'asc' },
    });
    theirs = day.slice(0, Math.ceil(day.length / 2)).map((v) => v.id);
    await h.owner.visit.updateMany({ where: { id: { in: theirs } }, data: { userId: away } });
    admin = await o.start();

    // GX: below North until MOVE, below South since (closure history written as the restructure job does)
    const r = await o.send(
      'post',
      '/admin/hierarchy/nodes',
      { treeKey: 'ORG_REPORTING', parentId: o.f.nodes.south, code: 'GX', name: 'GX', reason: 'test' },
      admin,
    );
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    gx = (r.body as { data: { id: string } }).data.id;
    await h.owner
      .$executeRaw`DELETE FROM hierarchy_closure_history WHERE tenant_id = ${t}::uuid AND descendant_id = ${gx}::uuid`;
    const hist = (ancestor: string, depth: number, from: string, to: string | null) =>
      h.owner
        .$executeRaw`INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from, valid_to)
        VALUES (${t}::uuid, 'ORG_REPORTING', ${ancestor}::uuid, ${gx}::uuid, ${depth}, ${from}::date, ${to}::date)`;
    await hist(gx, 0, '2026-11-01', null);
    await hist(o.f.nodes.root, 2, '2026-11-01', null);
    await hist(o.f.nodes.north, 1, '2026-11-01', MOVE);
    await hist(o.f.nodes.south, 1, MOVE, null);
    moved = await addFixViewer(h, o.f, {
      name: 'moved',
      mobile: '9100007710',
      places: [['ORG_REPORTING', gx, '2026-11-01']],
      grants: [],
    });
    // somebody with another calendar who left North before MOVE
    left = await addFixViewer(h, o.f, { name: 'left', mobile: '9100007711', places: [], grants: [] });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: t,
        treeKey: 'ORG_REPORTING',
        nodeId: o.f.nodes.north,
        userId: left,
        isPrimary: true,
        effectiveFrom: D('2026-11-01'),
        effectiveTo: D('2027-01-05'),
      },
    });
    const def = await h.owner.calendar.findFirstOrThrow({ where: { tenantId: t, isDefault: true, deletedAt: null } });
    const alt = await h.owner.calendar.create({ data: { tenantId: t, code: 'ALT', name: 'Other state' } });
    expect(alt.id).not.toBe(def.id);
    for (const u of [moved, left])
      await h.owner.employeeCalendar.create({
        data: { tenantId: t, userId: u, calendarId: alt.id, effectiveFrom: D('2026-11-01') },
      });
    // a completed visit of the moved person before and after the move
    const done = await h.owner.visit.findFirstOrThrow({
      where: { tenantId: t, status: { not: 'PLANNED' }, deletedAt: null },
    });
    const cust = await h.owner.customer.findFirstOrThrow({
      where: { tenantId: t, deletedAt: null, lat: { not: null } },
      orderBy: { name: 'asc' },
    });
    for (const [k, d] of [
      ['before', '2027-01-05'],
      ['after', '2027-01-08'],
    ] as const)
      visit[k] = (
        await h.owner.visit.create({
          data: {
            id: randomUUID(),
            tenantId: t,
            customerId: cust.id,
            userId: moved,
            plannedDate: D(d),
            status: done.status,
            workflowVersion: done.workflowVersion,
            completedAt: new Date(`${d}T08:00:00Z`),
          },
        })
      ).id;

    const N = [['ORG_REPORTING', o.f.nodes.north]] as [string, string][];
    const make = async (
      name: string,
      mobile: string,
      places: [string, string][],
      grants: Parameters<typeof addFixViewer>[2]['grants'],
    ) => {
      uid[name] = await addFixViewer(h, o.f, { name, mobile, places, grants });
      S[name] = await webLogin(h, o.f.T.code, mobile, DEMO_PASSWORD);
    };
    await make('part', '9100007701', N, [
      { scope: 'ORG', keys: [...ALL, ...VIEW, ...MAPK] },
      { scope: 'REPORTING_SUBTREE', keys: ['gps.timeline.view'] },
    ]);
    await make('none', '9100007702', N, [
      { scope: 'REPORTING_SUBTREE', keys: ['portal.org.access', 'audit.log.view'] },
    ]);
    await make('north', '9100007703', N, [{ scope: 'REPORTING_SUBTREE', keys: [...ALL, ...VIEW, ...MAPK] }]);
    await make(
      'terr',
      '9100007704',
      [['TERRITORY', o.f.nodes.t1]],
      [{ scope: 'TERRITORY_SUBTREE', keys: ['portal.org.access', ...VIEW, ...MAPK] }],
    );
    await make(
      'both',
      '9100007705',
      [
        ['TERRITORY', o.f.nodes.t1],
        ['ORG_REPORTING', o.f.nodes.north],
      ],
      [{ scope: 'REPORTING_SUBTREE', keys: ['portal.org.access', ...VIEW, ...MAPK] }],
    );
    await make('own', '9100007706', N, [{ scope: 'OWN', keys: ['portal.org.access', ...VIEW, ...MAPK] }]);
    await make('nocust', '9100007707', N, [
      { scope: 'ORG', keys: ['portal.org.access', 'beat.record.view', 'plan.record.view'] },
    ]);
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const get = (who: string, path: string, q: Record<string, string>) =>
    h
      .http()
      .get(`/api/v1/insights/${path}`)
      .query(q)
      .set((who === 'admin' ? admin : S[who]!).headers);
  const map = async (who: string, q: Record<string, string>): Promise<MapBody> => {
    const r = await get(who, 'map', q);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as MapBody;
  };
  const ids = (m: MapBody, layer: string) => (m.layers.find((l) => l.layer === layer)?.points ?? []).map((p) => p.id);

  it('#1 the map of a day before a node moved uses the structure of that day', async () => {
    const q = { layers: 'visits_completed' };
    expect(
      ids(await map('admin', { ...q, date: '2027-01-05', nodeId: o.f.nodes.north }), 'visits_completed'),
    ).toContain(visit.before);
    expect(
      ids(await map('admin', { ...q, date: '2027-01-05', nodeId: o.f.nodes.south }), 'visits_completed'),
    ).not.toContain(visit.before);
    expect(
      ids(await map('admin', { ...q, date: '2027-01-08', nodeId: o.f.nodes.south }), 'visits_completed'),
    ).toContain(visit.after);
    expect(
      ids(await map('admin', { ...q, date: '2027-01-08', nodeId: o.f.nodes.north }), 'visits_completed'),
    ).not.toContain(visit.after);
  });

  it('#2 mixed: who stood in the node on the days shown, by the structure of those days', async () => {
    const mixed = async (nodeId: string, from: string, to: string) => {
      const r = await get('admin', 'calendar', { nodeId, from, to, layers: 'planned_visits' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return (r.body.data as { mixed: boolean }).mixed;
    };
    expect(await mixed(o.f.nodes.north, '2027-01-04', '2027-01-06')).toBe(true);
    expect(await mixed(o.f.nodes.south, '2027-01-04', '2027-01-06')).toBe(false);
    expect(await mixed(o.f.nodes.south, '2027-01-07', '2027-01-10')).toBe(true);
    // the moved one and the one who left are no longer in North
    expect(await mixed(o.f.nodes.north, '2027-01-07', '2027-01-10')).toBe(false);
    expect(await mixed(o.f.nodes.north, '2027-01-06', '2027-01-06')).toBe(true);
  });

  it('#3 hiddenPeople of a node’s calendar under the condition of its lists of people', async () => {
    const days = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09', '2027-01-10'];
    for (const who of ['north', 'admin']) {
      const c = await get(who, 'calendar', {
        nodeId: o.f.nodes.north,
        from: days[0]!,
        to: days[6]!,
        layers: 'completed_visits',
      });
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      let listed = false;
      for (const date of days) {
        const d = await get(who, 'calendar/day', { nodeId: o.f.nodes.north, date, layer: 'completed_visits' });
        expect(d.status).toBe(200);
        listed ||= !!d.body.data.hiddenPeople;
      }
      expect(!!c.body.data.hiddenPeople, who).toBe(listed);
      expect(listed, who).toBe(who === 'north');
    }
  });

  it('a change the request did not calculate: the calendar and the figure both say until when they are complete', async () => {
    // a mark the request leaves to the job (as a refresh that gave up waiting): the stored value is answered with asOf
    const at = new Date('2026-06-01T00:00:00.000Z'); // before the clock of the test and of the server
    const mark = await h.owner.kpiDirtyMark.create({
      data: { tenantId: o.tenantId, userId: o.f.users.A, date: D('2027-01-07'), reason: 'failed:test', markedAt: at },
    });
    try {
      const nodeId = o.f.nodes.north;
      const cal = await get('admin', 'calendar', { nodeId, from: FIX.from, to: FIX.to, layers: 'planned_visits' });
      expect(cal.status, JSON.stringify(cal.body)).toBe(200);
      const fig = await h
        .http()
        .post('/api/v1/kpis/values')
        .set(admin.headers)
        .send({
          period: { from: FIX.from, to: FIX.to },
          codes: ['planned_visits'],
          subject: { kind: 'NODE', id: nodeId },
        });
      expect(fig.status, JSON.stringify(fig.body)).toBe(200);
      expect(cal.body.data.asOf).toBe(at.toISOString());
      expect(fig.body.data.asOf).toBe(at.toISOString());
    } finally {
      await h.owner.kpiDirtyMark.delete({ where: { id: mark.id } });
    }
  });

  it('tasks by due day: the hour that comes twice at midnight (Atlantic/Azores, 31 October 2027)', async () => {
    // 01:00 summer time (UTC+0) goes back to 00:00 (UTC-1): 00:00 to 01:00 local of 31 October comes twice
    const within = async (t: string, from: string, to: string) => {
      const [r] = await h.owner.$queryRaw<{ ok: boolean }[]>`
        SELECT ${dueWithinSql(Prisma.sql`${new Date(t)}::timestamptz`, from, to, 'Atlantic/Azores')} AS ok`;
      return r!.ok;
    };
    const cases: [string, string, boolean][] = [
      ['2027-10-30T23:59:00Z', '2027-10-30', true],
      ['2027-10-30T23:59:00Z', '2027-10-31', false],
      ['2027-10-31T00:00:00Z', '2027-10-31', true], // the first 00:00
      ['2027-10-31T00:30:00Z', '2027-10-31', true], // in the first of the two hours
      ['2027-10-31T01:30:00Z', '2027-10-31', true], // in the second
      ['2027-11-01T00:59:00Z', '2027-10-31', true], // 23:59 local
      ['2027-11-01T01:00:00Z', '2027-10-31', false],
      ['2027-11-01T01:00:00Z', '2027-11-01', true],
      ['2027-10-31T00:30:00Z', '2027-10-30', false],
    ];
    for (const [t, day, ok] of cases) expect(await within(t, day, day), `${t} ${day}`).toBe(ok);
  });

  it('#4 a team’s beat only for people whose membership is valid on the map’s day', async () => {
    const t = o.tenantId;
    const team = await h.owner.team.create({ data: { tenantId: t, code: 'MAPT', name: 'Map team' } });
    await h.owner.teamMembership.create({
      data: { tenantId: t, teamId: team.id, userId: o.f.users.A, effectiveFrom: D('2027-01-08') },
    });
    const beat = await h.owner.beat.create({ data: { tenantId: t, code: 'TB1', name: 'Team beat' } });
    // a customer that exists (the fixture keeps deleted ones of the demo seed)
    const cust = await h.owner.customer.findFirstOrThrow({
      where: { tenantId: t, deletedAt: null, lat: { not: null }, lng: { not: null } },
      orderBy: { name: 'asc' },
    });
    await h.owner.beatCustomer.create({ data: { tenantId: t, beatId: beat.id, customerId: cust.id, sequence: 1 } });
    await h.owner.beatAssignment.create({
      data: { tenantId: t, beatId: beat.id, kind: 'TEAM', teamId: team.id, effectiveFrom: D('2026-12-01') },
    });
    const paths = async (date: string) =>
      ((await map('admin', { layers: 'beats', date, userId: o.f.users.A })).layers[0]!.paths ?? []).map((p) => p.id);
    expect(await paths('2027-01-05')).not.toContain(beat.id);
    expect(await paths('2027-01-09')).toContain(beat.id);
  });

  it('above 2 000 shapes: the true total and truncated; beats without the customers’ key say why', async () => {
    await h.owner.geofence.createMany({
      data: Array.from({ length: 2001 }, (_, k) => ({
        id: randomUUID(),
        tenantId: o.tenantId,
        code: `GF${k}`,
        name: `Fence ${String(k).padStart(4, '0')}`,
        shape: 'CIRCLE',
        centerLat: 10.5,
        centerLng: 60.5,
        radiusM: 100,
        minLat: 10.49,
        minLng: 60.49,
        maxLat: 10.51,
        maxLng: 60.51,
      })),
    });
    const g = (await map('admin', { layers: 'geofences', bbox: '60,10,61,11' })).layers[0]!;
    expect(g).toMatchObject({ total: 2001, truncated: true });
    expect(g.shapes).toHaveLength(2000);
    const fine = (await map('admin', { layers: 'geofences', bbox: '73,19,75,21' })).layers[0]!;
    expect(fine.truncated).toBeUndefined();
    // a beat with more stops than are drawn: the first ones in order, and truncated on the layer
    const many = await h.owner.beat.create({ data: { tenantId: o.tenantId, code: 'MANY', name: 'Many stops' } });
    const stops = Array.from({ length: 201 }, (_, k) => ({
      id: randomUUID(),
      tenantId: o.tenantId,
      name: `Stop ${String(k).padStart(3, '0')}`,
      lat: 11.5,
      lng: 61.5,
    }));
    await h.owner.customer.createMany({ data: stops });
    await h.owner.beatCustomer.createMany({
      data: stops.map((c, k) => ({ tenantId: o.tenantId, beatId: many.id, customerId: c.id, sequence: k + 1 })),
    });
    const drawn = (await map('admin', { layers: 'beats', bbox: '61,11,62,12' })).layers[0]!;
    expect(drawn).toMatchObject({ total: 1, truncated: true });
    expect(drawn.paths![0]!.stops.map((x) => (x as { id: string }).id)).toEqual(stops.slice(0, 200).map((c) => c.id));
    const b = (await map('nocust', { layers: 'beats' })).layers[0]!;
    expect(b.stopsHidden).toBe(true);
    expect((await map('admin', { layers: 'beats' })).layers[0]!.stopsHidden).toBeUndefined();
  });

  it('tasks cell from today on: people listed as on past days (active with 0 too)', async () => {
    const r = await get('admin', 'calendar/day', {
      nodeId: o.f.nodes.north,
      date: FIX.today,
      layer: 'tasks',
      pageSize: '100',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = r.body.data.rows as { user: { id: string }; count: string }[];
    expect(rows.map((x) => x.user.id)).toEqual(expect.arrayContaining([o.f.users.A, o.f.users.B]));
    expect(rows.some((x) => x.count === '0')).toBe(true);
    expect(r.body.data.total.count).toBe(String(rows.reduce((a, x) => a + Number(x.count), 0)));
  });

  it('S1 an existing person or node looks like an unknown id to a caller without a key or scope', async () => {
    const bad: string[] = [];
    const f = await seedTestTenant(h, 'RB9X');
    const foreignNode =
      (await h.owner.hierarchyNode.findFirst({ where: { tenantId: f.tenantId } }))?.id ?? randomUUID();
    const cases: [string, Record<string, string>][] = [
      ['map', { date: DAY }],
      ['map', { date: DAY, layers: 'customers' }],
      ['calendar', { from: DAY, to: DAY }],
      ['calendar', { from: DAY, to: DAY, layers: 'tasks' }],
      ['calendar/day', { date: DAY, layer: 'tasks' }],
      ['calendar/day', { date: FIX.today, layer: 'tasks' }],
    ];
    for (const who of ['none', 'north', 'own', 'nocust'])
      for (const [path, base] of cases)
        for (const kind of path === 'calendar/day' ? ['nodeId'] : ['userId', 'nodeId']) {
          const ask = async (id: string) => {
            const r = await get(who, path, { ...base, [kind]: id });
            return `${r.status} ${r.body.error?.code ?? 'ok'}`;
          };
          const real = await ask(kind === 'userId' ? away : o.f.nodes.south);
          const unknown = await ask(randomUUID());
          const foreign = await ask(kind === 'userId' ? f.userId : foreignNode);
          const k = `${who} ${path} ${base.layers ?? base.layer ?? 'all'} ${kind}: ${real} / ${unknown} / ${foreign}`;
          if (
            foreign !== unknown ||
            (real !== unknown && !real.startsWith('200')) ||
            (real !== unknown && ['none', 'north', 'own'].includes(who))
          )
            bad.push(k);
        }
    expect(bad).toEqual([]);
  });

  it('S2 a node or person is accepted exactly when the filter options offer it', async () => {
    const wrong: unknown[] = [];
    const nodes = await h.owner.hierarchyNode.findMany({ where: { tenantId: o.tenantId, deletedAt: null } });
    const users = await h.owner.user.findMany({ where: { tenantId: o.tenantId, status: 'ACTIVE' } });
    for (const who of ['admin', 'part', 'north', 'terr', 'both', 'own', 'nocust'])
      for (const surface of ['MAP', 'CALENDAR'])
        for (const [kind, param, list] of [
          ['NODE', 'nodeId', nodes.filter((x) => x.treeKey === 'ORG_REPORTING').map((x) => x.id)],
          ['TERRITORY_NODE', 'nodeId', nodes.filter((x) => x.treeKey === 'TERRITORY').map((x) => x.id)],
          ['EMPLOYEE', 'userId', users.map((x) => x.id)],
        ] as const) {
          const r = await get(who, 'filter-options', { for: surface, kind, ids: list.slice(0, 50).join(',') });
          const offered = new Set(((r.body.data?.items ?? []) as { id: string }[]).map((x) => x.id));
          for (const id of list.slice(0, 50)) {
            const a = await get(who, surface === 'MAP' ? 'map' : 'calendar', {
              ...(surface === 'MAP' ? { date: DAY } : { from: DAY, to: DAY }),
              [param]: id,
            });
            if (offered.has(id) !== (a.status === 200)) wrong.push([who, surface, kind, id, offered.has(id), a.status]);
          }
        }
    expect(wrong).toEqual([]);
  }, 300_000);

  it('P11-B9-10 a caller who sees only themselves is offered exactly themselves on the calendar and the map', async () => {
    const items = async (surface: string, kind: string, q: Record<string, string> = {}) => {
      const r = await get('own', 'filter-options', { for: surface, kind, pageSize: '50', ...q });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return ((r.body.data?.items ?? []) as { id: string }[]).map((x) => x.id);
    };
    const someoneElse = o.f.users.A;
    const { name: other } = await h.owner.user.findUniqueOrThrow({ where: { id: someoneElse } });
    for (const surface of ['MAP', 'CALENDAR']) {
      expect(await items(surface, 'EMPLOYEE'), surface).toEqual([uid.own]);
      expect(await items(surface, 'EMPLOYEE', { q: 'own' }), surface).toEqual([uid.own]);
      expect(await items(surface, 'EMPLOYEE', { q: other }), surface).toEqual([]);
      expect(await items(surface, 'EMPLOYEE', { ids: `${uid.own},${someoneElse}` }), surface).toEqual([uid.own]);
      for (const kind of ['NODE', 'TERRITORY_NODE'])
        expect(await items(surface, kind), `${surface} ${kind}`).toEqual([]);
    }
    // and the screens take it: the calendar and the map of oneself
    expect((await get('own', 'map', { date: DAY, userId: uid.own! })).status).toBe(200);
    expect((await get('own', 'calendar', { from: DAY, to: DAY, userId: uid.own! })).status).toBe(200);
  });

  it('nothing outside the scope in any layer, box or narrowing', async () => {
    const t = o.tenantId;
    const secret = await h.owner.customer.create({
      data: { id: randomUUID(), tenantId: t, name: 'SECRET shop', lat: 20, lng: 73.8, assignedUserId: away },
    });
    const open = await h.owner.customer.findFirstOrThrow({
      where: { tenantId: t, assignedUserId: o.f.users.A, deletedAt: null, lat: { not: null } },
      orderBy: { name: 'asc' },
    });
    const beat = async (code: string, userId: string) => {
      const b = await h.owner.beat.create({ data: { tenantId: t, code, name: `${code} beat` } });
      await h.owner.beatCustomer.createMany({
        data: [
          { tenantId: t, beatId: b.id, customerId: secret.id, sequence: 1 },
          { tenantId: t, beatId: b.id, customerId: open.id, sequence: 2 },
        ],
      });
      await h.owner.beatAssignment.create({
        data: { tenantId: t, beatId: b.id, kind: 'USER', userId, effectiveFrom: D('2026-12-01') },
      });
      return b.id;
    };
    await beat('RVA', o.f.users.A);
    const theirB = await beat('RVS', away);
    const bad: string[] = [];
    for (const who of ['north', 'own', 'terr', 'nocust'])
      for (const q of [{}, { bbox: '73,19,75,21' }, { nodeId: o.f.nodes.north }, { nodeId: o.f.nodes.t1 }] as Record<
        string,
        string
      >[]) {
        const r = await get(who, 'map', { date: DAY, ...q });
        const text = JSON.stringify(r.body);
        if (
          ['north', 'own'].includes(who) &&
          (text.includes('SECRET') || text.includes(theirB) || theirs.some((x) => text.includes(x)))
        )
          bad.push(`${who} ${JSON.stringify(q)}`);
        if (who === 'nocust' && text.includes('SECRET')) bad.push(`${who} ${JSON.stringify(q)}`);
      }
    expect(bad).toEqual([]);
  });
});
