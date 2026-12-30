import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { expected, FIX_CODES, FIX_SUBJECTS, subjectOf as subjectIn } from '../fixtures/kpi-fix-expected.js';
import { addFixViewer, addKpiFixB3c, buildKpiFix, FIX, type KpiFix, type ViewerGrant } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Value = {
  code: string;
  value: string | null;
  reason?: string;
  numerator?: string;
  denominator?: string;
  [k: string]: unknown;
};
type Figures = { subject: object; period: object; items: Value[]; omitted: { code: string; reason: string }[] };

/**
 * POST /kpis/values (PHASE11_CONTRACT §8.2a) on KPI-FIX: the expected numbers are typed from §2.10, never calculated
 * here. The clock of the server stands at Monday 2027-01-11 10:00 in Kolkata.
 */
describeDb('Phase 11 B4a — figures of KPI-FIX over HTTP (§2.10, §8.2a)', () => {
  let h: Harness;
  let f: KpiFix;
  let admin: WebSession;

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KFV',
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, _m, path, body) =>
        h
          .http()
          .post(`/api/v1${path}`)
          .set({ ...s.headers, 'Idempotency-Key': crypto.randomUUID() })
          .send(body),
    );
    await addKpiFixB3c(h, f);
    // the seeded score is switched off until the owner confirms the weights
    await h.owner.kpiDefinition.updateMany({
      where: { tenantId: f.tenantId, code: 'productivity_score' },
      data: { active: true },
    });
    await h.app
      .get(InsightsFactsJob)
      .runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));
    admin = await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD);
  }, 180_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  const post = (body: object, s: WebSession = admin) =>
    h
      .http()
      .post('/api/v1/kpis/values')
      .set(s.headers)
      .send({ period: { from: FIX.from, to: FIX.to }, ...body });
  const figures = async (body: object, s?: WebSession): Promise<Figures> => {
    const r = await post(body, s);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Figures;
  };

  it('one figure of one person: the value with its parts, unit, period and names', async () => {
    const r = await figures({ codes: ['visit_adherence_pct'], subject: { kind: 'USER', id: f.users.A } });
    expect(r.subject).toMatchObject({ kind: 'USER', id: f.users.A, name: 'Person A' });
    expect(r.period).toMatchObject({ from: FIX.from, to: FIX.to, running: false, closed: false });
    expect(r.omitted).toEqual([]);
    expect(r.items).toEqual([
      expect.objectContaining({
        code: 'visit_adherence_pct',
        unit: 'PERCENT',
        direction: 'UP',
        value: '66.67',
        numerator: '6.00',
        denominator: '9.00',
      }),
    ]);
  });

  const CODES = [...FIX_CODES];
  const subjectOf = (who: string) => subjectIn(f, who);
  const shown = (items: Value[]) => Object.fromEntries(items.map((x) => [x.code, x.value ?? x.reason]));

  it.each(FIX_SUBJECTS)('§2.10 for %s: all figures, the team of the day, ties away from zero', async (who) => {
    const r = await figures({ codes: CODES, subject: subjectOf(who) });
    expect(r.omitted).toEqual([]);
    expect(shown(r.items)).toEqual(expected('1', who));
  });

  it('by territory: visits by the place of the person, coverage by that of the customer', async () => {
    const codes = ['completed_visits', 'missed_visits', 'sales_value', 'new_customers', 'coverage_pct'];
    const of = async (id: string) =>
      (await figures({ codes, subject: { kind: 'NODE', id } })).items.map((x) => x.value ?? x.reason);
    expect(await of(f.nodes.t1)).toEqual(['11.00', '4.00', '3400.75', '2.00', '54.55']);
    expect(await of(f.nodes.t2)).toEqual(['6.00', '1.00', '800.00', '1.00', '83.33']);
    expect(await of(f.nodes.area)).toEqual(['17.00', '5.00', '4200.75', '3.00', '64.71']);
  });

  type Part = { key: { kind: string; id?: string; name?: string; date?: string }; values: Value[] };
  type Parts = { rows: Part[]; totals: Value[]; pagination: object; hiddenPeople?: true; omitted: object[] };
  const parts = async (body: object, s: WebSession = admin): Promise<Parts> => {
    const r = await h
      .http()
      .post('/api/v1/kpis/breakdown')
      .set(s.headers)
      .send({ period: { from: FIX.from, to: FIX.to }, ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Parts;
  };
  /** Ten codes at most in one breakdown. */
  const table = async (body: object, codes: string[], s?: WebSession) => {
    const out: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < codes.length; i += 10) {
      const r = await parts({ ...body, codes: codes.slice(i, i + 10) }, s);
      for (const row of r.rows) Object.assign((out[row.key.id ?? row.key.date ?? ''] ??= {}), shown(row.values));
      Object.assign((out.total ??= {}), shown(r.totals));
    }
    return out;
  };

  it('breakdown of Root by child node: North and South as asked for alone, their total is Root', async () => {
    const t = await table({ by: 'CHILD_NODES', subject: subjectOf('root') }, CODES);
    // the seeded nodes of the test organization are below Root too, with nothing in them
    expect(t).toMatchObject({
      [f.nodes.north]: expected('1', 'north'),
      [f.nodes.south]: expected('1', 'south'),
      total: expected('1', 'root'),
    });
  });

  it('breakdown of the organization: top nodes of both trees; the customer without a person is in a territory', async () => {
    const seen = await table({ by: 'CHILD_NODES', subject: { kind: 'ORG' } }, ['planned_visits', 'coverage_pct']);
    expect(seen[f.nodes.root]).toEqual({ planned_visits: '23.00', coverage_pct: '68.75' });
    const t = await table({ by: 'CHILD_NODES', subject: { kind: 'ORG' }, tree: 'TERRITORY' }, [
      'planned_visits',
      'coverage_pct',
    ]);
    expect(t[f.nodes.area]).toEqual({ planned_visits: '23.00', coverage_pct: '64.71' });
    expect(t.total).toEqual({ planned_visits: '23.00', coverage_pct: '64.71' });
  });

  it('breakdown of North and South by person: only the days in this team, coverage on the last day', async () => {
    const t = await table({ by: 'PEOPLE', subject: subjectOf('north') }, CODES);
    expect(t[f.users.A]).toEqual(expected('1', 'A'));
    expect(t[f.users.B]).toEqual(expected('1', 'B'));
    // C was in North until Wednesday; C's customers belong to South on Sunday
    expect(t[f.users.C]).toMatchObject({
      planned_visits: '4.00',
      completed_visits: '3.00',
      visit_adherence_pct: '75.00',
      coverage_pct: 'NO_BASE',
      distance_travelled: '20.00',
      task_completion_pct: '0.00',
    });
    expect(t.total).toEqual(expected('1', 'north'));
    const south = await table({ by: 'PEOPLE', subject: subjectOf('south') }, CODES);
    expect(south[f.users.C]).toEqual(expected('1', 'south'));
    expect(south.total).toEqual(expected('1', 'south'));
  });

  it('breakdown of T2 by person: A has a customer there and no day there', async () => {
    const t = await table({ by: 'PEOPLE', subject: { kind: 'NODE', id: f.nodes.t2 } }, [
      'completed_visits',
      'coverage_pct',
    ]);
    expect(t[f.users.A]).toEqual({ completed_visits: '0.00', coverage_pct: '100.00' });
    expect(t[f.users.C]).toEqual({ completed_visits: '6.00', coverage_pct: '80.00' });
    expect(t).not.toHaveProperty(f.users.B);
    expect(t.total).toEqual({ completed_visits: '6.00', coverage_pct: '83.33' });
  });

  it('breakdown of North by day: the days add up to the week', async () => {
    const codes = ['planned_visits', 'completed_visits', 'sales_value', 'distance_travelled', 'attendance_pct'];
    const r = await parts({ by: 'DAY', subject: subjectOf('north'), codes });
    expect(r.rows.map((x) => x.key.date)).toEqual(FIX.days);
    const col = (n: number) => r.rows.map((x) => x.values[n]!.value ?? x.values[n]!.reason);
    expect(col(0)).toEqual(['3.00', '4.00', '4.00', '4.00', '0.00', '4.00', '0.00']);
    expect(col(1)).toEqual(['3.00', '3.00', '2.00', '2.00', '1.00', '3.00', '0.00']);
    expect(col(2)).toEqual(['2200.50', '750.00', '500.00', '450.25', '0.00', '0.00', '0.00']);
    expect(col(3)).toEqual(['30.85', '15.10', '26.50', '9.75', '0.00', '4.31', '0.00']);
    expect(col(4)).toEqual(['100.00', '66.67', '100.00', '50.00', 'NO_BASE', '50.00', 'NO_BASE']);
    expect(shown(r.totals)).toEqual({
      planned_visits: '19.00',
      completed_visits: '14.00',
      sales_value: '3900.75',
      distance_travelled: '86.50',
      attendance_pct: '76.92',
    });
  });

  it('order, search and pages: by the value as sent, the total is that of all rows that match', async () => {
    const ask = { by: 'PEOPLE', subject: subjectOf('root'), codes: ['planned_visits'], q: 'Person' };
    const names = (r: Parts) => r.rows.map((x) => x.key.name);
    expect(names(await parts(ask))).toEqual(['Person A', 'Person B', 'Person C']);
    const sort = { by: 'VALUE', code: 'planned_visits', dir: 'ASC' };
    expect(names(await parts({ ...ask, sort }))).toEqual(['Person B', 'Person C', 'Person A']);
    const page = await parts({ ...ask, sort, page: 2, pageSize: 2 });
    expect(names(page)).toEqual(['Person A']);
    expect(page.pagination).toEqual({ page: 2, pageSize: 2, total: 3 });
    expect(page.totals[0]!.value).toBe('23.00');
    const one = await parts({ ...ask, q: 'person b' });
    expect(names(one)).toEqual(['Person B']);
    expect(one.totals[0]!.value).toBe('6.00');
  });

  describe('who sees what (§2.10 "Scope cases")', () => {
    const KEYS = [
      'portal.org.access',
      'dashboard.team.view',
      'visit.record.view',
      'plan.record.view',
      'customer.record.view',
      'att.record.view',
      'gps.timeline.view',
    ];
    let n = 0;
    const viewer = async (places: [tree: string, nodeId: string][], grants: ViewerGrant[]) => {
      const mobile = `900001000${n++}`;
      const id = await addFixViewer(h, f, { name: `Viewer ${n}`, mobile, places, grants });
      return { id, s: await webLogin(h, f.T.code, mobile, DEMO_PASSWORD) };
    };
    const status = async (s: WebSession, subject: object, codes = ['visit_adherence_pct']) =>
      (await post({ codes, subject }, s)).status;

    it('manager of North', async () => {
      const m = await viewer(
        [
          ['ORG_REPORTING', f.nodes.north],
          ['TERRITORY', f.nodes.t2],
        ],
        [{ scope: 'REPORTING_SUBTREE', keys: KEYS }],
      );
      const r = await figures({ codes: ['visit_adherence_pct', 'distance_travelled', 'task_completion_pct'] }, m.s);
      expect(r.subject).toMatchObject({ kind: 'NODE', id: f.nodes.north });
      // the team figure has C's work until Wednesday; the distance only that of people the manager can see today
      expect(shown(r.items)).toEqual({ visit_adherence_pct: '63.16', distance_travelled: '66.50' });
      expect(r.omitted).toEqual([{ code: 'task_completion_pct', reason: 'PERMISSION' }]);
      for (const other of ['south', 'root', 't1', 't2', 'C', 'org'])
        expect(await status(m.s, subjectOf(other)), other).toBe(404);
      expect(await status(m.s, subjectOf('A'))).toBe(200);
      const list = await parts({ by: 'PEOPLE', codes: ['planned_visits'] }, m.s);
      expect(list.rows.map((x) => [x.key.name, x.values[0]!.value])).toEqual([
        ['Person A', '9.00'],
        ['Person B', '6.00'],
        [expect.stringMatching(/^Viewer/), '0.00'],
      ]);
      expect(list.totals[0]!.value).toBe('15.00');
      expect(list.hiddenPeople).toBe(true);
      expect(JSON.stringify(list)).not.toContain('Person C');
    });

    it('manager of South: the person has all days, the row and the node only those in South', async () => {
      const m = await viewer([['ORG_REPORTING', f.nodes.south]], [{ scope: 'REPORTING_SUBTREE', keys: KEYS }]);
      const planned = async (body: object) =>
        (await figures({ codes: ['planned_visits'], ...body }, m.s)).items[0]!.value;
      expect(await planned({})).toBe('4.00');
      expect(await planned({ subject: subjectOf('C') })).toBe('8.00');
      const list = await parts({ by: 'PEOPLE', codes: ['planned_visits'] }, m.s);
      expect(list.rows[0]).toMatchObject({ key: { name: 'Person C' }, values: [{ value: '4.00' }] });
      expect(list).not.toHaveProperty('hiddenPeople');
    });

    it('regional manager of T1', async () => {
      const m = await viewer([['TERRITORY', f.nodes.t1]], [{ scope: 'TERRITORY_SUBTREE', keys: KEYS }]);
      const r = await figures({ codes: ['coverage_pct'] }, m.s);
      expect(r.subject).toMatchObject({ kind: 'NODE', id: f.nodes.t1 });
      expect(r.items[0]!.value).toBe('54.55');
      for (const other of ['t2', 'north', 'root', 'C', 'org'])
        expect(await status(m.s, subjectOf(other)), other).toBe(404);
    });

    it('one role by reporting line and one by territory: people of both, no node; without a subject my own figures', async () => {
      const m = await viewer(
        [
          ['ORG_REPORTING', f.nodes.north],
          ['TERRITORY', f.nodes.t1],
        ],
        [
          { scope: 'REPORTING_SUBTREE', keys: ['portal.org.access', 'dashboard.team.view'] },
          { scope: 'TERRITORY_SUBTREE', keys: ['visit.record.view', 'plan.record.view'] },
        ],
      );
      expect(await status(m.s, subjectOf('A'))).toBe(200);
      expect(await status(m.s, subjectOf('B'))).toBe(200);
      for (const other of ['C', 'north', 't1', 'root', 'org'])
        expect(await status(m.s, subjectOf(other)), other).toBe(404);
      expect((await figures({ codes: ['visit_adherence_pct'] }, m.s)).subject).toMatchObject({ kind: 'ME' });
    });

    it('the screen for everybody and the key of a figure only for my node: without a subject my node, not only me', async () => {
      const m = await viewer(
        [['ORG_REPORTING', f.nodes.north]],
        [
          { scope: 'ORG', keys: ['portal.org.access', 'dashboard.team.view'] },
          { scope: 'REPORTING_SUBTREE', keys: ['visit.record.view', 'plan.record.view'] },
        ],
      );
      const r = await figures({ codes: ['visit_adherence_pct'] }, m.s);
      expect(r.subject).toMatchObject({ kind: 'NODE', id: f.nodes.north });
    });

    it('what is outside the scope answers like an unknown id, also in a request that breaks a rule', async () => {
      const m = await viewer([['ORG_REPORTING', f.nodes.north]], [{ scope: 'REPORTING_SUBTREE', keys: KEYS }]);
      const nobody = '00000000-0000-4000-8000-000000000000';
      const broken = {
        filterOfPerson: { codes: ['planned_visits'], filters: { teamId: nobody } },
        noType: { codes: ['target_achievement_pct'] },
        unknownType: { codes: ['target_achievement_pct'], targetType: 'NO_SUCH_TYPE' },
        coverageByDay: { codes: ['coverage_pct'], bucket: 'DAY' },
      };
      const at = async (body: object) => (await post(body, m.s)).status;
      for (const [name, body] of Object.entries(broken)) {
        const person = (id: string) => ({ ...body, subject: { kind: 'USER', id } });
        const got = [await at(person(nobody)), await at(person(f.users.C))];
        expect(got, name).toEqual([404, 404]);
        if (name === 'filterOfPerson') continue;
        const node = (id: string) => ({ ...body, subject: { kind: 'NODE', id } });
        expect([await at(node(nobody)), await at(node(f.nodes.south))], name).toEqual([404, 404]);
        const filter = (nodeId: string) => ({ ...body, filters: { nodeId } });
        expect([await at(filter(nobody)), await at(filter(f.nodes.south))], name).toEqual([404, 404]);
        // in scope the rule is said
        expect([await at(person(f.users.A)), await at(node(f.nodes.north))], name).toEqual([400, 400]);
      }
      const own = {
        codes: ['planned_visits'],
        subject: { kind: 'USER', id: f.users.A },
        filters: { nodeId: f.nodes.north },
      };
      expect(await at(own)).toBe(400);
      const days = async (id: string) =>
        (
          await h
            .http()
            .post('/api/v1/kpis/breakdown')
            .set(m.s.headers)
            .send({
              period: { from: FIX.from, to: FIX.to },
              codes: ['coverage_pct'],
              by: 'DAY',
              subject: { kind: 'NODE', id },
            })
        ).status;
      expect([await days(nobody), await days(f.nodes.south), await days(f.nodes.north)]).toEqual([404, 404, 400]);
    });

    it('without any key: my own figures, nobody else', async () => {
      const m = await viewer([['ORG_REPORTING', f.nodes.north]], [{ scope: 'OWN', keys: ['portal.org.access'] }]);
      const r = await figures({ codes: ['planned_visits', 'distance_travelled'] }, m.s);
      expect(r.subject).toMatchObject({ kind: 'ME' });
      expect(shown(r.items)).toEqual({ planned_visits: '0.00', distance_travelled: '0.00' });
      expect(await status(m.s, subjectOf('A'))).toBe(403);
      expect(await status(m.s, subjectOf('north'))).toBe(403);
      // nor whether an id exists
      const nobody = '00000000-0000-4000-8000-000000000000';
      for (const kind of ['USER', 'NODE']) expect(await status(m.s, { kind, id: nobody })).toBe(403);
    });
  });

  it('a person of another organization, and an unknown figure', async () => {
    const T = await seedTestTenant(h, 'KFO');
    const other = await h.owner.user.findFirstOrThrow({ where: { tenantId: T.tenantId } });
    expect((await post({ codes: ['distance_travelled'], subject: { kind: 'USER', id: other.id } })).status).toBe(404);
    const r = await post({ codes: ['no_such_kpi'], subject: { kind: 'ORG' } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('UNKNOWN_KPI');
  });
});
