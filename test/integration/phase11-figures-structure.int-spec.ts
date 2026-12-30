import { expected } from '../fixtures/kpi-fix-expected.js';
import { D, figureOrg, type FigureOrg, type Parts, show } from '../fixtures/figure-org.js';
import { addFixViewer, FIX, FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
import { vi } from 'vitest';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const [MON, TUE, WED, THU, FRI] = FIX.days as unknown as [string, string, string, string, string];
const PLANNED = 'planned_visits';
const DONE = 'completed_visits';

/**
 * Rows of a breakdown when the structure changes in the middle of the period (PHASE11_CONTRACT §2.8a). Node R below Root:
 *   T  directly below R on Mon and Tue, below the new node M from Wed on   (a level put in)
 *   U  below L on Mon and Tue, directly below R from Wed on                (a level taken out; L is removed)
 *   K  below R on Mon and Tue, elsewhere from Wed on                       (moved away)
 *   X  below R until Thu, then removed
 * Planned visits: t 2 on each day Mon to Fri, u 1 on each day, k 3 on each day, x 4 on Monday; z has none.
 * v (left the organization) completed 1 visit in T on Monday and w (left too) nothing. Expected numbers are typed.
 */
describeDb('Phase 11 B4a — rows of a breakdown over a changed structure (§2.8a)', () => {
  let h: Harness;
  let o: FigureOrg;
  let n: FigureOrg['n'];
  let admin: WebSession;
  let lead: WebSession;

  /** The structure of a node over time: [ancestor, depth, first day, day after the last]. */
  const history = async (node: string, rows: [string, number, string, string | null][]) => {
    const key = { tenantId: o.tenantId, treeKey: 'ORG_REPORTING', descendantId: n[node]! };
    await h.owner.hierarchyClosureHistory.deleteMany({ where: key });
    await h.owner.hierarchyClosureHistory.createMany({
      data: rows.map(([a, depth, from, to]) => ({
        ...key,
        ancestorId: n[a]!,
        depth,
        validFrom: D(from),
        validTo: to ? D(to) : null,
      })),
    });
  };

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KFS');
    n = o.n;
    const { node, person, fact } = o;
    await o.level('SUBTEAM');
    // the structure of today
    await node('R', 'Root');
    await node('M', 'R');
    await node('T', 'M');
    await node('U', 'R');
    await node('K', 'Root');
    await node('L', 'Root');
    await node('X', 'Root');
    await node('W', 'Root');
    await node('V', 'Root');
    await node('Y', 'Root');
    const [begin, end] = ['2026-11-01', null];
    const self = (node: string, from = begin, to: string | null = end): [string, number, string, string | null] => [
      node,
      0,
      from,
      to,
    ];
    // … and how it came about
    await history('M', [self('M', WED), ['R', 1, WED, end], ['Root', 2, WED, end]]);
    await history('T', [
      self('T'),
      ['R', 1, begin, WED],
      ['Root', 2, begin, WED],
      ['M', 1, WED, end],
      ['R', 2, WED, end],
      ['Root', 3, WED, end],
    ]);
    await history('L', [self('L', begin, WED), ['R', 1, begin, WED], ['Root', 2, begin, WED]]);
    await history('U', [
      self('U'),
      ['L', 1, begin, WED],
      ['R', 2, begin, WED],
      ['Root', 3, begin, WED],
      ['R', 1, WED, end],
      ['Root', 2, WED, end],
    ]);
    await history('K', [self('K'), ['R', 1, begin, WED], ['Root', 2, begin, WED], ['Root', 1, WED, end]]);
    await history('X', [self('X', begin, FRI), ['R', 1, begin, FRI], ['Root', 2, begin, FRI]]);
    for (const x of ['L', 'X']) {
      await h.owner.hierarchyNode.update({ where: { id: n[x]! }, data: { deletedAt: new Date() } });
      await h.owner.$executeRaw`DELETE FROM hierarchy_closure WHERE descendant_id = ${n[x]!}::uuid`;
    }

    await person('t', 'T');
    await person('u', 'U');
    await person('k', 'K');
    await person('x', 'X', { to: THU });
    await person('z', 'T');
    await person('v', 'T', { left: true });
    await person('w', 'T', { left: true });
    for (const x of ['One', 'Two', 'Three']) await person(x, 'W');
    await addFixViewer(h, o.f, {
      name: 'Lead of R',
      mobile: '9000008899',
      places: [['ORG_REPORTING', n.R!]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys: FIX_MANAGER_KEYS }],
    });
    admin = await o.start();
    lead = await webLogin(h, o.f.T.code, '9000008899', DEMO_PASSWORD);

    for (const day of [MON, TUE, WED, THU, FRI]) {
      await fact('t', 'T', day, { plannedVisits: 2, plannedToDate: 2 });
      await fact('u', 'U', day, { plannedVisits: 1, plannedToDate: 1 });
      await fact('k', 'K', day, { plannedVisits: 3, plannedToDate: 3 });
    }
    await fact('x', 'X', MON, { plannedVisits: 4, plannedToDate: 4 });
    await fact('v', 'T', MON, { completedVisits: 1 });
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const parts = (s: WebSession, body: object) => o.parts(s, { subject: { kind: 'NODE', id: n.R }, ...body });
  const one = async (s: WebSession, node: string, code = PLANNED) => {
    return (await o.values(s, { codes: [code], subject: { kind: 'NODE', id: n[node] } })).items[0]!.value;
  };
  const column = (r: Parts, i = 0) =>
    Object.fromEntries(
      r.rows.map((x) => [`${x.key.name ?? x.key.date}${x.key.inactive ? ' (inactive)' : ''}`, show(x.values[i]!)]),
    );

  describe('child nodes: every fact once, in the row of the node directly below on that day', () => {
    it('for the organization: with the level put in, the level taken out, the node that moved and the removed ones', async () => {
      const r = await parts(admin, { by: 'CHILD_NODES', codes: [PLANNED] });
      expect(column(r)).toEqual({
        T: '4.00',
        M: '6.00',
        'L (inactive)': '2.00',
        U: '3.00',
        K: '6.00',
        'X (inactive)': '4.00',
      });
      expect(r.totals[0]!.value).toBe('25.00');
      expect(await one(admin, 'R')).toBe('25.00');
      // asked for alone: all days of the node, wherever it was
      expect(await one(admin, 'T')).toBe('10.00');
      expect(await one(admin, 'K')).toBe('15.00');
      expect(await one(admin, 'U')).toBe('5.00');
    });

    it('for the manager of R: no removed node and none that is elsewhere today, but the figure of R is complete', async () => {
      const r = await parts(lead, { by: 'CHILD_NODES', codes: [PLANNED] });
      expect(column(r)).toEqual({ T: '4.00', M: '6.00', U: '3.00' });
      expect(r.totals[0]!.value).toBe('13.00');
      expect(await one(lead, 'R')).toBe('25.00');
    });

    it('a removed node cannot be asked for, by nobody', async () => {
      for (const s of [admin, lead])
        for (const x of ['L', 'X']) {
          const r = await o.ask(s, 'values', { codes: [PLANNED], subject: { kind: 'NODE', id: n[x] } });
          expect(r.status).toBe(404);
          expect(r.body.error.code).toBe('NOT_FOUND');
        }
    });
  });

  describe('people', () => {
    it('only their days in the node; zeros are listed, somebody who left only with work', async () => {
      const planned = await parts(admin, { by: 'PEOPLE', codes: [PLANNED] });
      expect(column(planned)).toEqual({
        'Lead of R': '0.00',
        t: '10.00',
        u: '5.00',
        k: '6.00',
        x: '4.00',
        z: '0.00',
      });
      expect(planned.totals[0]!.value).toBe('25.00');
      // with a figure in which v has work, v is there; w has none at all
      const both = await parts(admin, { by: 'PEOPLE', codes: [PLANNED, DONE] });
      expect(column(both, 1)).toMatchObject({ 'v (inactive)': '1.00', t: '0.00' });
      expect(both.rows.map((r) => r.key.name)).not.toContain('w');
      expect(both.hiddenPeople).toBeUndefined();
    });

    it('for the manager: without those who are elsewhere today, and the answer says that there is more', async () => {
      const r = await parts(lead, { by: 'PEOPLE', codes: [PLANNED] });
      expect(column(r)).toEqual({ 'Lead of R': '0.00', t: '10.00', u: '5.00', z: '0.00' });
      expect(r.totals[0]!.value).toBe('15.00');
      expect(r.hiddenPeople).toBe(true);
      expect(JSON.stringify(r)).not.toContain(o.p.k);
      // the flag does not depend on the search
      expect((await parts(lead, { by: 'PEOPLE', codes: [PLANNED], q: 'z' })).hiddenPeople).toBe(true);
    });
  });

  it('by day: a day to come has its planned visits and no 0 for the rest', async () => {
    const day = '2027-01-12';
    await o.fact('t', 'T', day, { plannedVisits: 2, plannedToDate: 0 });
    const r = await parts(admin, {
      by: 'DAY',
      codes: [PLANNED, DONE, 'visit_adherence_pct'],
      period: { from: '2027-01-10', to: day },
    });
    expect(r.rows.map((x) => x.values.map(show))).toEqual([
      ['0.00', '0.00', 'NO_BASE'],
      ['0.00', '0.00', 'NO_BASE'],
      ['2.00', 'NO_BASE', 'NO_BASE'],
    ]);
    expect(r.totals.map(show)).toEqual(['2.00', '0.00', 'NO_BASE']);
    // a week that has not begun is never BUILDING
    const next = await o.values(admin, {
      codes: [PLANNED, DONE, 'visit_adherence_pct', 'coverage_pct'],
      subject: { kind: 'NODE', id: n.R },
      period: { from: '2027-01-18', to: '2027-01-24' },
    });
    expect(next.items.map(show)).toEqual(['0.00', '0.00', 'NO_BASE', 'NO_BASE']);
  });

  it('a row whose source is gone and a row that is not calculated yet: their own reason, the total never a part', async () => {
    const labels = { en: 'x', hi: 'x', mr: 'x' };
    const formula = { kind: 'SUM', numerator: { attended_days: 1, 'outcome:ORDER': 1 } };
    const made = await o.send(
      'post',
      '/admin/kpi-definitions',
      { code: 'x_mix', labels, unit: 'COUNT', formula },
      admin,
    );
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    await o.fact('One', 'W', MON, { attendedDays: 1, dyn: { 'outcome:ORDER': 2 } });
    await o.fact('Two', 'W', MON, { attendedDays: 1, dyn: {} });
    await o.fact('Three', 'W', MON, { attendedDays: null, dyn: { 'outcome:ORDER': 5 } });
    const ask = {
      by: 'PEOPLE',
      codes: ['x_mix', DONE],
      subject: { kind: 'NODE', id: n.W },
      period: { from: MON, to: MON },
    };
    const r = await parts(admin, ask);
    expect(column(r)).toEqual({ One: '3.00', Two: 'BUILDING', Three: 'RETENTION' });
    expect(r.totals[0]).toMatchObject({ value: null, reason: 'RETENTION' });
    // another figure of the same answer is not touched
    expect(r.totals[1]!.value).toBe('0.00');
    // the search narrows the total too: only the one that is still to come
    const two = await parts(admin, { ...ask, q: 'Tw' });
    expect(two.totals[0]).toMatchObject({ value: null, reason: 'BUILDING' });
  });

  it('two rows that show the same number are in the order of their names', async () => {
    // 2 of 3 = 66.666… and 6 667 of 10 000 = 66.67: both are sent as 66.67
    await o.fact('One', 'W', TUE, { plannedToDate: 3, completedPlannedVisits: 2 });
    await o.fact('Two', 'W', TUE, { plannedToDate: 10_000, completedPlannedVisits: 6_667 });
    await o.fact('Three', 'W', TUE, { plannedToDate: 2, completedPlannedVisits: 1 });
    const names = async (dir: string) => {
      const code = 'visit_adherence_pct';
      const r = await parts(admin, {
        by: 'PEOPLE',
        codes: [code],
        subject: { kind: 'NODE', id: n.W },
        period: { from: TUE, to: TUE },
        sort: { by: 'VALUE', code, dir },
      });
      return r.rows.map((x) => `${x.key.name} ${x.values[0]!.value}`);
    };
    expect(await names('DESC')).toEqual(['One 66.67', 'Two 66.67', 'Three 50.00']);
    expect(await names('ASC')).toEqual(['Three 50.00', 'One 66.67', 'Two 66.67']);
  });

  it('top nodes of the organization: also one that was put below another in the period, and one that was removed', async () => {
    const top = async (): Promise<Record<string, string | null>> => {
      const r = await o.parts(admin, { subject: { kind: 'ORG' }, by: 'CHILD_NODES', codes: [PLANNED] });
      return { ...column(r), total: r.totals[0]!.value };
    };
    const before = await top();
    expect(Object.keys(before)).toEqual(['Root', 'total']);
    // V stood beside Root on Mon and Tue and is below it from Wed on; Y stood beside Root until it was removed
    await history('V', [
      ['V', 0, '2026-11-01', null],
      ['Root', 1, WED, null],
    ]);
    await history('Y', [['Y', 0, '2026-11-01', WED]]);
    await h.owner.hierarchyNode.update({ where: { id: n.Y! }, data: { deletedAt: new Date() } });
    await h.owner.$executeRaw`DELETE FROM hierarchy_closure WHERE descendant_id = ${n.Y!}::uuid`;
    await o.person('tv', 'V');
    await o.person('ty', 'Y', { to: TUE });
    for (const day of [MON, TUE, WED]) await o.fact('tv', 'V', day, { plannedVisits: 5, plannedToDate: 5 });
    await o.fact('ty', 'Y', MON, { plannedVisits: 7, plannedToDate: 7 });
    expect(await top()).toEqual({
      Root: (Number(before.Root) + 5).toFixed(2),
      V: '10.00',
      'Y (inactive)': '7.00',
      total: (Number(before.Root) + 22).toFixed(2),
    });
  });

  it('coverage while the first run of the job has stored only a part: the whole figure, never the part', async () => {
    const north = async () => {
      const r = await o.values(admin, { codes: ['coverage_pct'], subject: { kind: 'NODE', id: o.f.nodes.north } });
      return r.items[0]!.value;
    };
    const whole = expected('1', 'north').coverage_pct;
    expect(await north()).toBe(whole);
    // as after one block: some rows, and no note that the period is complete
    const rows = await h.owner.kpiPeriodFact.findMany({ where: { tenantId: o.tenantId, edition: 'LIVE' } });
    const gone = rows.filter((_, i) => i % 2 === 0).map((r) => r.id);
    expect(gone.length).toBeGreaterThan(0);
    await h.owner.kpiPeriodFact.deleteMany({ where: { id: { in: gone } } });
    await h.owner.$executeRaw`DELETE FROM kpi_period_calculated WHERE tenant_id = ${o.tenantId}::uuid`;
    expect(await north()).toBe(whole);
  });

  it('the point of the running week is the value of the week', async () => {
    const r = await o.values(admin, {
      codes: [PLANNED, DONE],
      subject: { kind: 'NODE', id: n.R },
      period: { preset: 'THIS_WEEK' },
      bucket: 'WEEK',
    });
    for (const v of r.items) expect(v.trend!.map((t) => t.value)).toEqual([v.value]);
    expect(r.items[0]!.value).toBe('2.00');
  });
});
