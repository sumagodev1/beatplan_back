import { vi } from 'vitest';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Option = { id: string; code: string | null; name: string; path?: string; inactive?: true };
type Options = { available: boolean; items: Option[]; page: number; hasMore: boolean };

const KPI = 'planned_visits';
const KINDS = { NODE: 'nodeId', TERRITORY_NODE: 'territoryNodeId', TEAM: 'teamId', EMPLOYEE: 'userId' } as const;
type Kind = keyof typeof KINDS;
const SURFACE = 'dashboard.team.view';
const REPORT = 'report.standard.view';
const PLANS = 'plan.record.view';

/**
 * Options of the filters (PHASE11_CONTRACT §8.2b). Reporting tree: Root > Region > Team T, Team U; Root > Other.
 * Territory tree: Area > TerrEast, TerrWest. People: Tina (Team T, TerrEast), Uma (Team U), Omar (Other, TerrWest),
 * Lee (Team T, left the organization). Teams: Alpha {Tina}, Beta {Omar}, Gone {Lee}, Empty {}.
 */
describeDb('Phase 11 B4a — filter options (§8.2b)', () => {
  let h: Harness;
  let o: FigureOrg;
  let foreign: Awaited<ReturnType<typeof seedTestTenant>>;
  const s: Record<string, WebSession> = {};
  const team: Record<string, string> = {};

  const get = (who: string, q: Record<string, string>) =>
    h
      .http()
      .get('/api/v1/insights/filter-options')
      .query({ for: 'KPI', key: KPI, ...q })
      .set(s[who]!.headers);
  const options = async (who: string, kind: Kind, q: Record<string, string> = {}): Promise<Options> => {
    const r = await get(who, { kind, pageSize: '50', ...q });
    expect(r.status, `${who} ${kind} ${JSON.stringify(r.body)}`).toBe(200);
    return r.body.data as Options;
  };
  /** Only what this test made: the organization of KPI-FIX has people and nodes of its own. */
  const names = (r: Options) => {
    const mine = new Set([...Object.values(o.p), ...Object.values(o.n), ...Object.values(team)]);
    return r.available ? r.items.filter((i) => mine.has(i.id)).map((i) => i.name) : 'none';
  };

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KFO');
    foreign = await seedTestTenant(h, 'KFOX');
    await o.node('Region', 'Root');
    await o.node('Team T', 'Region');
    await o.node('Team U', 'Region');
    await o.node('Other', 'Root');
    await o.node('TerrEast', 'Area');
    await o.node('TerrWest', 'Area');
    await o.person('Tina', 'Team T');
    await o.person('Uma', 'Team U');
    await o.person('Omar', 'Other');
    await o.person('Lee', 'Team T', { left: true });
    await o.place(o.p.Tina!, 'TerrEast');
    await o.place(o.p.Omar!, 'TerrWest');
    await h.owner.user.update({ where: { id: o.p.Tina }, data: { email: 'secret.address@kfo.test' } });
    for (const [name, member] of [
      ['Alpha', 'Tina'],
      ['Beta', 'Omar'],
      ['Gone', 'Lee'],
      ['Empty', null],
    ] as const) {
      const t = await h.owner.team.create({ data: { tenantId: o.tenantId, code: `TM-${name}`, name } });
      team[name] = t.id;
      if (member)
        await h.owner.teamMembership.create({
          data: { tenantId: o.tenantId, teamId: t.id, userId: o.p[member]!, effectiveFrom: D('2026-11-01') },
        });
    }
    const all = ['portal.org.access'];
    const sub = 'REPORTING_SUBTREE' as const;
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      manager: {
        name: 'Viewer manager',
        mobile: '9000007701',
        places: [['ORG_REPORTING', o.n.Region!]],
        grants: [{ scope: sub, keys: [...all, SURFACE, PLANS] }],
      },
      // depth 1 = the own node and the ones directly below it
      shallow: {
        name: 'Viewer shallow',
        mobile: '9000007702',
        places: [['ORG_REPORTING', o.n.Root!]],
        grants: [{ scope: sub, depth: 1, keys: [...all, SURFACE, PLANS] }],
      },
      territory: {
        name: 'Viewer territory',
        mobile: '9000007703',
        places: [['TERRITORY', o.n.TerrEast!]],
        grants: [{ scope: 'TERRITORY_SUBTREE', keys: [...all, SURFACE, PLANS] }],
      },
      // the dashboard for everybody, the plans only of the region: the smaller one decides
      narrow: {
        name: 'Viewer narrow',
        mobile: '9000007704',
        places: [['ORG_REPORTING', o.n.Region!]],
        grants: [
          { scope: 'ORG', keys: [...all, SURFACE] },
          { scope: sub, keys: [PLANS] },
        ],
      },
      // two screens with different scopes: what either of them opens is offered
      two: {
        name: 'Viewer two',
        mobile: '9000007705',
        places: [
          ['ORG_REPORTING', o.n['Team U']!],
          ['TERRITORY', o.n.TerrWest!],
        ],
        grants: [
          { scope: sub, keys: [...all, SURFACE] },
          { scope: 'TERRITORY_SUBTREE', keys: [REPORT] },
          { scope: 'ORG', keys: [PLANS] },
        ],
      },
      // only the own figures are open, and they take no filter
      own: {
        name: 'Viewer own',
        mobile: '9000007708',
        places: [['ORG_REPORTING', o.n.Region!]],
        grants: [{ scope: 'OWN', keys: [...all, SURFACE, PLANS] }],
      },
      unplaced: {
        name: 'Viewer unplaced',
        mobile: '9000007709',
        places: [],
        grants: [{ scope: sub, keys: [...all, SURFACE, PLANS] }],
      },
      // people of both trees are open, but no node is: nothing that could be filtered
      crossed: {
        name: 'Viewer crossed',
        mobile: '9000007710',
        places: [
          ['ORG_REPORTING', o.n.Region!],
          ['TERRITORY', o.n.TerrEast!],
        ],
        grants: [
          { scope: sub, keys: [...all, SURFACE] },
          { scope: 'TERRITORY_SUBTREE', keys: [PLANS] },
        ],
      },
      noFigure: {
        name: 'Viewer no figure',
        mobile: '9000007706',
        places: [['ORG_REPORTING', o.n.Region!]],
        grants: [{ scope: 'ORG', keys: [...all, SURFACE] }],
      },
      noScreen: {
        name: 'Viewer no screen',
        mobile: '9000007707',
        places: [['ORG_REPORTING', o.n.Region!]],
        grants: [{ scope: 'ORG', keys: [...all, PLANS] }],
      },
    };
    for (const v of Object.values(viewers)) await addFixViewer(h, o.f, v);
    s.admin = await o.start();
    for (const [who, v] of Object.entries(viewers)) s[who] = await webLogin(h, o.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('what each caller is offered (typed), without a key of the management screens', async () => {
    const offered = async (who: string) => {
      const out: Partial<Record<Kind, string | string[]>> = {};
      for (const k of Object.keys(KINDS) as Kind[]) out[k] = names(await options(who, k));
      return out;
    };
    expect(await offered('manager')).toEqual({
      NODE: ['Region', 'Team T', 'Team U'],
      TERRITORY_NODE: 'none',
      TEAM: ['Alpha'],
      EMPLOYEE: ['Tina', 'Uma'],
    });
    expect(await offered('shallow')).toEqual({
      NODE: ['Root', 'Other', 'Region'],
      TERRITORY_NODE: 'none',
      TEAM: ['Beta'],
      EMPLOYEE: ['Omar'],
    });
    expect(await offered('territory')).toEqual({
      NODE: 'none',
      TERRITORY_NODE: ['TerrEast'],
      TEAM: ['Alpha'],
      EMPLOYEE: ['Tina'],
    });
    expect(await offered('narrow')).toEqual({
      NODE: ['Region', 'Team T', 'Team U'],
      TERRITORY_NODE: 'none',
      TEAM: ['Alpha'],
      EMPLOYEE: ['Tina', 'Uma'],
    });
    expect(await offered('two')).toEqual({
      NODE: ['Team U'],
      TERRITORY_NODE: ['TerrWest'],
      TEAM: ['Beta'],
      EMPLOYEE: ['Omar', 'Uma'],
    });
    expect(await offered('admin')).toEqual({
      NODE: ['Root', 'Other', 'Region', 'Team T', 'Team U'],
      TERRITORY_NODE: ['Area', 'TerrEast', 'TerrWest'],
      TEAM: ['Alpha', 'Beta'],
      EMPLOYEE: ['Omar', 'Tina', 'Uma'],
    });
  });

  it('an option is offered exactly when the figures accept it as a filter, for every caller, kind and id', async () => {
    const nobody = '00000000-0000-4000-8000-000000000000';
    const ids: Record<Kind, string[]> = {
      NODE: Object.values(o.n),
      TERRITORY_NODE: Object.values(o.n),
      TEAM: Object.values(team),
      EMPLOYEE: [...Object.values(o.p), foreign.userId],
    };
    const subjects: Record<string, object[]> = {
      admin: [{ kind: 'ORG' }],
      manager: [{ kind: 'NODE', id: o.n.Region }],
      shallow: [{ kind: 'NODE', id: o.n.Root }],
      territory: [{ kind: 'NODE', id: o.n.TerrEast }],
      narrow: [{ kind: 'NODE', id: o.n.Region }],
      two: [
        { kind: 'NODE', id: o.n['Team U'] },
        { kind: 'NODE', id: o.n.TerrWest },
      ],
    };
    let accepted = 0;
    let refused = 0;
    for (const [who, list] of Object.entries(subjects))
      for (const kind of Object.keys(KINDS) as Kind[]) {
        const asked = [...ids[kind], nobody];
        const offered = new Set((await options(who, kind, { ids: asked.join(',') })).items.map((i) => i.id));
        for (const id of asked) {
          const status = [];
          for (const subject of list)
            status.push(
              (await o.ask(s[who]!, 'values', { subject, codes: [KPI], filters: { [KINDS[kind]]: id } })).status,
            );
          for (const x of status) expect([200, 404], `${who} ${kind} ${id}`).toContain(x);
          expect(offered.has(id), `${who} ${kind} ${id}: ${status.join()}`).toBe(status.includes(200));
          if (offered.has(id)) accepted++;
          else refused++;
        }
      }
    expect(accepted).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(40);
  }, 120_000);

  it('no option where the figures take no filter: only my own figures, no place, or no node open for all keys', async () => {
    for (const who of ['own', 'unplaced', 'crossed'])
      for (const kind of Object.keys(KINDS) as Kind[]) {
        const id =
          kind === 'EMPLOYEE'
            ? (await h.owner.user.findFirstOrThrow({ where: { tenantId: o.tenantId, name: `Viewer ${who}` } })).id
            : o.p.Tina!;
        expect(await options(who, kind, { ids: `${id},${o.p.Tina}` }), `${who} ${kind}`).toMatchObject({
          available: false,
          items: [],
        });
        const r = await o.ask(s[who]!, 'values', { codes: [KPI], filters: { userId: id } });
        expect([400, 404], `${who} ${kind}`).toContain(r.status);
      }
  });

  it('P11-B9-10 the calendar names its subject: the same caller is offered exactly themselves there, KPI still nothing', async () => {
    // by tenant: other specs of the same database have their own 'Viewer own' (phase11-reports-work)
    const me = (await h.owner.user.findFirstOrThrow({ where: { tenantId: o.tenantId, name: 'Viewer own' } })).id;
    const calendar = async (kind: Kind, q: Record<string, string> = {}) => {
      const r = await h
        .http()
        .get('/api/v1/insights/filter-options')
        .query({ for: 'CALENDAR', kind, pageSize: '50', ...q })
        .set(s.own!.headers);
      expect(r.status, `${kind} ${JSON.stringify(r.body)}`).toBe(200);
      return (r.body.data as Options).items.map((i) => i.id);
    };
    expect(await calendar('EMPLOYEE')).toEqual([me]);
    expect(await calendar('EMPLOYEE', { q: 'Viewer own' })).toEqual([me]);
    expect(await calendar('EMPLOYEE', { q: 'Tina' })).toEqual([]);
    expect(await calendar('EMPLOYEE', { ids: `${me},${o.p.Tina}` })).toEqual([me]);
    expect(await calendar('NODE')).toEqual([]);
    expect(await calendar('TERRITORY_NODE')).toEqual([]);
    for (const kind of Object.keys(KINDS) as Kind[])
      expect(await options('own', kind, { ids: me }), kind).toMatchObject({ available: false, items: [] });
  });

  it('a path never names a node above the scope; a person only a node the caller may see', async () => {
    const path = (r: Options, name: string) => r.items.find((i) => i.name === name)?.path;
    const mine = await options('manager', 'NODE');
    expect([path(mine, 'Region'), path(mine, 'Team T')]).toEqual([undefined, 'Region']);
    expect(path(await options('admin', 'NODE'), 'Team T')).toBe('Root / Region');
    expect(path(await options('manager', 'EMPLOYEE'), 'Tina')).toBe('Team T');
    // a Regional Manager sees Tina by the territory, and no node of the reporting tree
    expect(path(await options('territory', 'EMPLOYEE'), 'Tina')).toBeUndefined();
    for (const who of ['manager', 'narrow', 'territory'])
      for (const kind of Object.keys(KINDS) as Kind[])
        expect(JSON.stringify(await options(who, kind)), `${who} ${kind}`).not.toMatch(/Root|"Area/);
  });

  it('search: code and name, wildcards are letters; never phone or e-mail, and neither is in the answer', async () => {
    const found = async (q: string) => names(await options('admin', 'EMPLOYEE', { q }));
    expect(await found('tin')).toEqual(['Tina']);
    expect(await found('STR-Uma')).toEqual(['Uma']);
    const { mobile } = await h.owner.user.findUniqueOrThrow({ where: { id: o.p.Tina } });
    for (const q of [mobile, mobile.slice(-6), 'secret.address', 'kfo.test', '%', '_ina', '\\'])
      expect(await found(q), q).toEqual([]);
    expect(JSON.stringify(await options('admin', 'EMPLOYEE'))).not.toMatch(/90000088|secret\.address/);
    // outside the scope a search finds nothing either
    expect((await options('manager', 'EMPLOYEE', { q: 'Omar' })).items).toEqual([]);
    expect(await options('manager', 'EMPLOYEE', { q: 'Omar' })).toMatchObject({ available: true, hasMore: false });
  });

  it('names for a choice: what is not offered is not in the answer; pages', async () => {
    const ids = [o.p.Tina, o.p.Omar, o.p.Lee, foreign.userId].join(',');
    expect(names(await options('manager', 'EMPLOYEE', { ids }))).toEqual(['Tina']);
    const first = await options('admin', 'EMPLOYEE', { pageSize: '1' });
    const second = await options('admin', 'EMPLOYEE', { pageSize: '1', page: '2' });
    expect([first.items.length, first.hasMore, second.page]).toEqual([1, true, 2]);
    expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
  });

  it('people who left: only with the organization in scope for every key', async () => {
    const with_ = await options('admin', 'EMPLOYEE', { includeInactive: 'true', q: 'Lee' });
    expect(with_.items).toEqual([expect.objectContaining({ name: 'Lee', inactive: true })]);
    for (const who of ['manager', 'narrow', 'territory', 'two']) {
      const r = await get(who, { kind: 'EMPLOYEE', includeInactive: 'true' });
      expect([r.status, r.body.error.details?.[0]?.code], who).toEqual([400, 'NOT_ALLOWED']);
    }
  });

  it('a request that cannot be answered: without a key of the screen or of the figure, unknown screen, figure or size', async () => {
    for (const who of ['noFigure', 'noScreen']) {
      const r = await get(who, { kind: 'EMPLOYEE' });
      expect([r.status, r.body.error.code], who).toEqual([403, 'FORBIDDEN']);
      // the figure itself shows no more: refused without a screen, left out without its own key
      const v = await o.ask(s[who]!, 'values', { codes: [KPI], subject: { kind: 'ORG' } });
      expect([v.status, v.body.data?.items ?? []], who).toEqual([who === 'noScreen' ? 403 : 200, []]);
    }
    const bad: [Record<string, string>, string][] = [
      [{ kind: 'NODE', key: 'no_such_kpi' }, 'key'],
      [{ kind: 'NODE', key: Array.from({ length: 31 }, (_, i) => `k${i}`).join(',') }, 'key'],
      [{ kind: 'NODE', pageSize: '51' }, 'pageSize'],
      [{ kind: 'NODE', q: 'x'.repeat(81) }, 'q'],
      [{ kind: 'NODE', ids: Array.from({ length: 51 }, () => o.n.Root).join(',') }, 'ids'],
    ];
    for (const [q, path] of bad) {
      const r = await get('admin', q);
      expect([r.status, r.body.error?.details?.[0]?.path], path).toEqual([400, path]);
    }
    // B8 built the DATASET surface: a key that is no dataset is the address of nothing (phase11-builder tests the rest)
    expect((await get('admin', { kind: 'NODE', for: 'DATASET' })).status).toBe(404);
    expect(await options('admin', 'NODE', { kind: 'CUSTOMER' })).toMatchObject({ available: false, items: [] });
  });
});
