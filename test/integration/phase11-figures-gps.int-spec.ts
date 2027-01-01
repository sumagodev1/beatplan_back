import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { TargetFigures } from '../../src/planning/target-figures.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { addKpiFixB3c, buildKpiFix, FIX, type KpiFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { reportFile } from '../support/report-file.js';

type Value = {
  code: string;
  value: string | null;
  reason?: string;
  previous?: string | null;
  changePct?: string | null;
  changePoints?: string | null;
  hiddenPeople?: true;
  closedValueAvailable?: false;
  numerator?: string;
  denominator?: string;
  trend?: { from: string; value: string | null; reason?: string }[];
  [k: string]: unknown;
};
type Rpt23 = {
  rows: { key: string; cells: Record<string, unknown>; reasons?: Record<string, string> }[];
  totals: { cells: Record<string, unknown>; reasons?: Record<string, string> };
};
type Row = { key: { kind: string; id?: string; date?: string; name?: string }; values: Value[] };
type Answer = { items: Value[]; hiddenPeople?: true; omitted: { code: string; reason: string }[] };
type Parts = { rows: Row[]; totals: Value[]; hiddenPeople?: true; omitted: { code: string; reason: string }[] };

const D = (day: string) => new Date(`${day}T00:00:00.000Z`);
const [MON, TUE, WED, THU, FRI] = FIX.days as unknown as [string, string, string, string, string];
const KM = 'distance_travelled';
const TRACK = 'tracking_compliance_pct';
const VISITS = 'x_visits';
const PER_VISIT = 'x_km_per_visit';

/**
 * Distance and tracked time of teams (PHASE11_CONTRACT §2.8b): without the whole organization in scope for
 * gps.timeline.view only the caller and people open to the caller today count, in every value of every answer.
 *
 * Team X with X1 (A, C) and X2 (B, D). B left on Wednesday evening, D on Friday evening; both have no place today:
 *           Mon    Tue    Wed    Thu    Fri   | tracked/expected        | visits
 *   A km    10     0      12     8            | Mon 60/120              | Mon 2, Wed 1, Thu 1
 *   B km    5      7      4                   | Mon 30/60               | Mon 1, Tue 2, Wed 1
 *   C km    –                                 | Thu 45/60               | Thu 2
 *   D km    –                                 | Fri 20/40               | –
 * The expected numbers are typed by hand from this table.
 */
describeDb('Phase 11 B4a — distance and tracked time of a team (§2.8b)', () => {
  let h: Harness;
  let f: KpiFix;
  let admin: WebSession;
  let lead: WebSession;
  let leadId = '';
  let roleId = '';
  let x = '';
  let x1 = '';
  let x2 = '';
  const p: Record<string, string> = {};

  const send = (m: 'post' | 'patch', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`/api/v1${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const place = (userId: string, nodeId: string, to: string | null = null) =>
    h.owner.nodeUserAssignment.create({
      data: {
        tenantId: f.tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId,
        userId,
        isPrimary: true,
        effectiveFrom: D('2026-11-01'),
        effectiveTo: to ? D(to) : null,
      },
    });
  const person = async (name: string, mobile: string) =>
    (
      await h.owner.user.create({
        data: {
          tenantId: f.tenantId,
          employeeCode: `GPS-${name}`,
          name: `Gps ${name}`,
          mobile,
          status: 'ACTIVE',
          createdAt: new Date('2026-01-01T06:00:00Z'),
        },
      })
    ).id;
  const fact = (userId: string, nodeId: string, day: string, v: [km: number, t: number, e: number, visits: number]) => {
    const [distanceKm, trackedMinutes, expectedMinutes, completedVisits] = v;
    const set = { distanceKm, trackedMinutes, expectedMinutes, completedVisits };
    const key = { tenantId: f.tenantId, userId, date: D(day), edition: 'LIVE' };
    return h.owner.kpiDailyFact.upsert({
      where: { date_tenantId_userId_edition: key },
      create: { ...key, orgNodeId: nodeId, ...set },
      update: { orgNodeId: nodeId, ...set },
    });
  };
  const scope = async (dataScope: 'REPORTING_SUBTREE' | 'ORG', keys?: string[]) => {
    await h.owner.role.update({
      where: { id: roleId },
      data: { dataScope, ...(keys ? { permissionKeys: keys } : {}) },
    });
    await h.owner.tenant.update({ where: { id: f.tenantId }, data: { authzVersion: { increment: 1 } } });
  };
  const KEYS = [
    'portal.org.access',
    'dashboard.team.view',
    'gps.timeline.view',
    'visit.record.view',
    'target.record.view',
    'kpi.definition.manage',
  ];

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KFG',
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, m, path, body) => send(m, path, body, s),
    );
    await addKpiFixB3c(h, f);
    const node = async (parentId: string, code: string) => {
      const body = { treeKey: 'ORG_REPORTING', parentId, code, name: code, reason: 'test' };
      const r = await send('post', '/admin/hierarchy/nodes', body, f.session);
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      return r.body.data.id as string;
    };
    x = await node(f.nodes.root, 'GX');
    x1 = await node(x, 'GX1');
    x2 = await node(x, 'GX2');
    await h.owner.$executeRaw`
      UPDATE hierarchy_closure_history SET valid_from = '2026-11-01' WHERE tenant_id = ${f.tenantId}::uuid`;
    for (const [n, name] of ['A', 'B', 'C', 'D'].entries()) p[name] = await person(name, `900000099${n}`);
    await place(p.A!, x1);
    await place(p.C!, x1);
    await place(p.B!, x2, '2027-01-06');
    await place(p.D!, x2, '2027-01-08');
    leadId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: f.tenantId, mobile: '9876543211' } })).id;
    await h.owner.nodeUserAssignment.deleteMany({ where: { userId: leadId } });
    await place(leadId, x);
    roleId = (
      await h.owner.role.create({
        data: {
          tenantId: f.tenantId,
          key: 'GPS_LEAD',
          name: 'GPS lead',
          status: 'ACTIVE',
          dataScope: 'REPORTING_SUBTREE',
          permissionKeys: KEYS,
          calculatedChannel: 'WEB',
          confirmedChannel: 'WEB',
        },
      })
    ).id;
    await h.owner.userRole.deleteMany({ where: { userId: leadId } });
    await h.owner.userRole.create({ data: { tenantId: f.tenantId, userId: leadId, roleId } });
    await scope('REPORTING_SUBTREE');

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));
    admin = await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD);
    lead = await webLogin(h, f.T.code, '9876543211', DEMO_PASSWORD);
    const own = async (code: string, unit: string, formula: object) => {
      const labels = { en: code, hi: code, mr: code };
      const r = await send('post', '/admin/kpi-definitions', { code, labels, unit, formula });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    };
    await own(VISITS, 'COUNT', { kind: 'SUM', numerator: { completed_visits: 1 } });
    await own(PER_VISIT, 'DISTANCE', {
      kind: 'RATIO',
      numerator: { distance_km: 1 },
      denominator: { completed_visits: 1 },
      scale: 1,
    });
    await h.app
      .get(InsightsFactsJob)
      .runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });

    await fact(p.A!, x1, '2026-12-30', [20, 0, 0, 0]);
    await fact(p.A!, x1, MON, [10, 60, 120, 2]);
    await fact(p.A!, x1, WED, [12, 0, 0, 1]);
    await fact(p.A!, x1, THU, [8, 0, 0, 1]);
    await fact(p.B!, x2, MON, [5, 30, 60, 1]);
    await fact(p.B!, x2, TUE, [7, 0, 0, 2]);
    await fact(p.B!, x2, WED, [4, 0, 0, 1]);
    await fact(p.C!, x1, THU, [0, 45, 60, 2]);
    await fact(p.D!, x2, FRI, [0, 20, 40, 0]);
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const week = { from: FIX.from, to: FIX.to };
  const team = () => ({ kind: 'NODE', id: x });
  const values = async (s: WebSession, body: object): Promise<Answer> => {
    const r = await h
      .http()
      .post('/api/v1/kpis/values')
      .set(s.headers)
      .send({ subject: team(), period: week, ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Answer;
  };
  const parts = async (s: WebSession, body: object): Promise<Parts> => {
    const r = await h
      .http()
      .post('/api/v1/kpis/breakdown')
      .set(s.headers)
      .send({ subject: team(), period: week, ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Parts;
  };
  /** B4b: the item of one target type in the targets API (GET /admin/targets/achievement, a node, the week). */
  const achievement = async (s: WebSession, nodeId: string, typeCode: string) => {
    const r = await h
      .http()
      .get(`/api/v1/admin/targets/achievement?periodId=${f.periods.week}&periodKind=WEEK&nodeId=${nodeId}`)
      .set(s.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const items = (r.body.data as { items: ({ typeCode: string } & Record<string, unknown>)[] }).items;
    const { type: _t, typeCode: _c, planned: _p, ...rest } = items.find((i) => i.typeCode === typeCode)!;
    return rest;
  };
  /** "30.00", with a star when people are left out, or the reason. */
  const show = (v: Value | undefined) => (v ? `${v.value ?? v.reason}${v.hiddenPeople ? '*' : ''}` : 'none');
  const cells = (v: Value[]): Record<string, string> => Object.fromEntries(v.map((i) => [i.code, show(i)]));
  const column = (r: Parts, n = 0): Record<string, string> =>
    Object.fromEntries(r.rows.map((o) => [o.key.date ?? o.key.name ?? '', show(o.values[n])]));
  const codes = [KM, TRACK, PER_VISIT, VISITS];

  it('the week: every measure of a figure counts the same people; other figures stay complete', async () => {
    expect(cells((await values(admin, { codes })).items)).toEqual({
      [KM]: '46.00',
      [TRACK]: '55.36', // 155 / 280
      [PER_VISIT]: '4.60', // 46 / 10
      [VISITS]: '10.00',
    });
    const mine = await values(lead, { codes });
    expect(cells(mine.items)).toEqual({
      [KM]: '30.00*',
      [TRACK]: '58.33*', // 105 / 180
      [PER_VISIT]: '5.00*', // 30 / 6, not 30 / 10
      [VISITS]: '10.00',
    });
    expect(mine.hiddenPeople).toBe(true);
    expect(mine.items.find((i) => i.code === PER_VISIT)).toMatchObject({ numerator: '30.00', denominator: '6.00' });
  });

  it('by day: the days add up to the week, a day of only hidden people is SCOPE, minutes are not distance', async () => {
    const day = { by: 'DAY', codes: [KM, TRACK, PER_VISIT, VISITS] };
    const all = await parts(admin, day);
    const mine = await parts(lead, day);
    const rest = { '2027-01-09': '0.00', '2027-01-10': '0.00' };
    expect(column(all)).toEqual({
      [MON]: '15.00',
      [TUE]: '7.00',
      [WED]: '16.00',
      [THU]: '8.00',
      [FRI]: '0.00',
      ...rest,
    });
    // on Friday D has minutes but no distance: nobody is left out of the distance
    expect(column(mine)).toEqual({
      [MON]: '10.00*',
      [TUE]: 'SCOPE*',
      [WED]: '12.00*',
      [THU]: '8.00',
      [FRI]: '0.00',
      ...rest,
    });
    expect(column(mine, 1)).toMatchObject({ [MON]: '50.00*', [THU]: '75.00', [FRI]: 'SCOPE*' });
    expect(column(mine, 2)).toMatchObject({ [MON]: '5.00*', [TUE]: 'SCOPE*', [WED]: '12.00*', [THU]: '2.67' });
    expect(column(mine, 3)).toMatchObject({ [MON]: '3.00', [TUE]: '2.00', [WED]: '2.00', [THU]: '3.00' });
    const tuesday = mine.rows.find((r) => r.key.date === TUE)!.values[2]!;
    expect(tuesday).not.toHaveProperty('numerator');
    expect(cells(mine.totals)).toEqual({ [KM]: '30.00*', [TRACK]: '58.33*', [PER_VISIT]: '5.00*', [VISITS]: '10.00' });
    expect(mine.hiddenPeople).toBe(true);
  });

  it('by person and by child node: both add up to the team', async () => {
    const people = await parts(lead, { by: 'PEOPLE', codes: [KM, PER_VISIT] });
    expect(column(people)).toMatchObject({ 'Gps A': '30.00', 'Gps C': '0.00' });
    expect(Object.keys(column(people))).not.toContain('Gps B');
    // the total is that of the list, so nobody is left out of it; the answer says that people are not in the list
    expect(cells(people.totals)).toEqual({ [KM]: '30.00', [PER_VISIT]: '5.00' });
    expect(people.hiddenPeople).toBe(true);
    const nodes = await parts(lead, { by: 'CHILD_NODES', codes: [KM, TRACK] });
    expect(column(nodes)).toEqual({ GX1: '30.00', GX2: 'SCOPE*' });
    expect(cells(nodes.totals)[KM]).toBe('30.00*');
    const all = await parts(admin, { by: 'CHILD_NODES', codes: [KM, TRACK] });
    expect(column(all)).toEqual({ GX1: '30.00', GX2: '16.00' });
    expect(column(all, 1)).toEqual({ GX1: '58.33', GX2: '50.00' });
  });

  it('a row without a value is last in both directions', async () => {
    for (const dir of ['ASC', 'DESC']) {
      const r = await parts(lead, { by: 'DAY', codes: [KM], sort: { by: 'VALUE', code: KM, dir } });
      expect(r.rows.at(-1)!.key.date, dir).toBe(TUE);
    }
  });

  it('trend and the period before: no change when other people are left out', async () => {
    const ask = { codes: [KM], compare: 'PREVIOUS', bucket: 'DAY' };
    const [mine] = (await values(lead, ask)).items;
    expect(mine).toMatchObject({ value: '30.00', previous: '20.00', changePct: null, hiddenPeople: true });
    expect(mine!.trend!.map((t) => t.value ?? t.reason)).toEqual([
      '10.00',
      'SCOPE',
      '12.00',
      '8.00',
      '0.00',
      '0.00',
      '0.00',
    ]);
    const [all] = (await values(admin, ask)).items;
    expect(all).toMatchObject({ value: '46.00', previous: '20.00', changePct: '130.00' });
    expect(all).not.toHaveProperty('hiddenPeople');
    const [one] = (await values(lead, { ...ask, subject: { kind: 'USER', id: p.A } })).items;
    expect(one).toMatchObject({ value: '30.00', previous: '20.00', changePct: '50.00' });
  });

  it('manager and organization directly after each other, in both orders', async () => {
    const one = async (s: WebSession) => show((await values(s, { codes: [KM] })).items[0]);
    expect([await one(lead), await one(admin), await one(lead)]).toEqual(['30.00*', '46.00', '30.00*']);
    expect(await Promise.all([one(admin), one(lead), one(admin), one(lead)])).toEqual([
      '46.00',
      '30.00*',
      '46.00',
      '30.00*',
    ]);
  });

  it('a person who left cannot be asked for, as subject or as filter', async () => {
    for (const body of [{ subject: { kind: 'USER', id: p.B } }, { subject: team(), filters: { userId: p.B } }]) {
      const r = await h
        .http()
        .post('/api/v1/kpis/values')
        .set(lead.headers)
        .send({ codes: [KM], period: week, ...body });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
    }
  });

  it('the preview of a definition counts the same people', async () => {
    const ask = {
      unit: 'DISTANCE',
      formula: { kind: 'RATIO', numerator: { distance_km: 1 }, denominator: { completed_visits: 1 }, scale: 1 },
      subject: team(),
      period: week,
    };
    const r = await send('post', '/admin/kpi-definitions/preview', ask, lead);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(show((r.body.data as Answer).items[0])).toBe('5.00*');
    const all = await send('post', '/admin/kpi-definitions/preview', ask);
    expect(show((all.body.data as Answer).items[0])).toBe('4.60');
  });

  it('with the whole organization in scope for gps.timeline.view everybody counts, whatever the surface key', async () => {
    const other = await h.owner.role.create({
      data: {
        tenantId: f.tenantId,
        key: 'GPS_ALL',
        name: 'GPS all',
        status: 'ACTIVE',
        dataScope: 'ORG',
        permissionKeys: ['gps.timeline.view'],
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: f.tenantId, userId: leadId, roleId: other.id } });
    await scope('REPORTING_SUBTREE');
    expect(cells((await values(lead, { codes: [KM] })).items)).toEqual({ [KM]: '46.00' });
    await h.owner.userRole.deleteMany({ where: { userId: leadId, roleId: other.id } });
    await scope('REPORTING_SUBTREE');
    expect(cells((await values(lead, { codes: [KM] })).items)).toEqual({ [KM]: '30.00*' });
  });

  it('a depth of 1 from Root counts only placements on Root and directly below it, for every figure', async () => {
    const codes = [VISITS, KM];
    const ask = { codes, subject: { kind: 'NODE', id: f.nodes.root } };
    // 17 completed visits of KPI-FIX in North and South, 10 of team X two levels down; 91.625 km and 46
    expect(cells((await values(admin, ask)).items)).toEqual({ [VISITS]: '27.00', [KM]: '137.63' });
    await h.owner.nodeUserAssignment.updateMany({ where: { userId: leadId }, data: { nodeId: f.nodes.root } });
    await scope('REPORTING_SUBTREE');
    expect(cells((await values(lead, ask)).items)).toEqual({ [VISITS]: '27.00', [KM]: '121.63*' });
    await h.owner.role.update({ where: { id: roleId }, data: { scopeMaxDepth: 1 } });
    await scope('REPORTING_SUBTREE');
    expect(cells((await values(lead, ask)).items)).toEqual({ [VISITS]: '17.00', [KM]: '91.63' });
    await h.owner.role.update({ where: { id: roleId }, data: { scopeMaxDepth: null } });
    await h.owner.nodeUserAssignment.updateMany({ where: { userId: leadId }, data: { nodeId: x } });
    await scope('REPORTING_SUBTREE');
  });

  describe('a target for distance', () => {
    const T = { codes: ['target_achievement_pct', 'gap'], targetType: 'KM' };
    const ask = () => ({ ...T, period: { periodId: f.periods.week } });

    beforeAll(async () => {
      const { tenantId } = f;
      const list = await h.owner.masterList.findFirstOrThrow({ where: { tenantId, key: 'target_type' } });
      await h.owner.masterValue.create({
        data: {
          tenantId,
          listId: list.id,
          code: 'KM',
          labels: { en: 'Distance' },
          metadata: { kpiKey: KM, unit: 'KM' }, // not a unit we know: the KPI's is used
        },
      });
      const live = await h.owner.target.findFirst({ where: { tenantId, status: 'PUBLISHED' } });
      const w = await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId, key: 'target', isPublished: true },
      });
      for (const [nodeId, value] of [
        [x, 100],
        [x1, 60],
        [x2, 40],
      ] as const)
        await h.owner.target.create({
          data: {
            tenantId,
            periodId: f.periods.week,
            nodeId,
            typeCode: 'KM',
            value,
            status: live?.status ?? 'PUBLISHED',
            workflowVersion: w.version,
          },
        });
    });

    it('no percentage and no gap when people are left out of the actual', async () => {
      const all = await values(admin, ask());
      expect(all.items.map(show)).toEqual(['46.00', '54.00']);
      expect(all.items.map((i) => i.unit)).toEqual(['PERCENT', 'DISTANCE']);
      const mine = await values(lead, ask());
      expect(mine.items.map(show)).toEqual(['PARTIAL*', 'PARTIAL*']);
      expect(mine.items[0]).toMatchObject({ numerator: '30.00', denominator: '100.00', hiddenPeople: true });
      expect(mine.items[0]).not.toHaveProperty('level');
      expect(mine.hiddenPeople).toBe(true);
      // B4b: the targets API says the same (§2.8b): actual and target, no percentage and no gap for the manager
      expect(await achievement(admin, x, 'KM')).toEqual({ target: 100, actual: 46, gap: 54, achievementPct: 46 });
      expect(await achievement(lead, x, 'KM')).toEqual({
        target: 100,
        actual: 30,
        gap: null,
        achievementPct: null,
        reason: 'PARTIAL',
        hiddenPeople: true,
      });
    });

    it('child rows: a number where nobody is left out, and no total from a part', async () => {
      const mine = await parts(lead, { ...ask(), by: 'CHILD_NODES' });
      expect(column(mine)).toEqual({ GX1: '50.00', GX2: 'SCOPE*' });
      expect(mine.totals.map(show)).toEqual(['SCOPE*', 'SCOPE*']); // the total says too that people are left out
      const all = await parts(admin, { ...ask(), by: 'CHILD_NODES' });
      expect(column(all)).toEqual({ GX1: '50.00', GX2: '40.00' });
      expect(show(all.totals[0])).toBe('46.00');
    });

    it('a frozen actual of a node only for the whole organization; the others get theirs against the frozen target', async () => {
      const snapshot = {
        tenantId: f.tenantId,
        periodId: f.periods.week,
        kpiCode: KM,
        subjectKind: 'NODE',
        frozen: true,
      };
      await h.owner.kpiSnapshot.createMany({
        data: [
          { ...snapshot, subjectId: x, targetValue: 120, actualValue: 48 },
          { ...snapshot, subjectId: x1, targetValue: 60, actualValue: 33 },
        ],
      });
      expect((await values(admin, ask())).items.map(show)).toEqual(['40.00', '72.00']);
      const mine = (await values(lead, ask())).items[0]!;
      expect(mine).toMatchObject({
        value: null,
        reason: 'PARTIAL',
        numerator: '30.00',
        denominator: '120.00',
        closedValueAvailable: false,
      });
      const one = await values(lead, { ...ask(), subject: { kind: 'NODE', id: x1 } });
      expect(one.items[0]).toMatchObject({ value: '50.00', closedValueAvailable: false });
      // B4b: the targets API — the frozen actual of the node only for the whole organization
      expect(await achievement(admin, x, 'KM')).toEqual({ target: 120, actual: 48, gap: 72, achievementPct: 40 });
      expect(await achievement(lead, x, 'KM')).toEqual({
        target: 120,
        actual: 30,
        gap: null,
        achievementPct: null,
        reason: 'PARTIAL',
        closedValueAvailable: false,
        hiddenPeople: true,
      });
      // retention deleted the location part of the closed row and of the facts
      await h.owner.kpiSnapshot.updateMany({ where: { subjectId: x1, kpiCode: KM }, data: { actualValue: null } });
      const kept = await h.owner.kpiDailyFact.findMany({ where: { orgNodeId: x1, date: { gte: D(MON) } } });
      await h.owner.kpiDailyFact.updateMany({
        where: { orgNodeId: x1, date: { gte: D(MON) } },
        data: { distanceKm: null },
      });
      for (const s of [admin, lead]) {
        const r = await values(s, { ...ask(), subject: { kind: 'NODE', id: x1 } });
        expect(r.items.map(show)).toEqual(['RETENTION', 'RETENTION']);
      }
      const sum = async (s: WebSession) => show((await parts(s, { ...ask(), by: 'CHILD_NODES' })).totals[0]);
      expect([await sum(admin), await sum(lead)]).toEqual(['RETENTION', 'RETENTION*']);
      for (const k of kept)
        await h.owner.kpiDailyFact.updateMany({
          where: { tenantId: f.tenantId, userId: k.userId, date: k.date, edition: k.edition },
          data: { distanceKm: k.distanceKm },
        });
    });

    it('a file narrows a frozen node figure by its export key: the live part, closedValueAvailable false (B6c, RPT-23)', async () => {
      // the lead sees and may do everything for the whole organization, but export only for the own team (a second role)
      await scope('ORG', [...KEYS, 'report.standard.view']);
      const exporter = await h.owner.role.create({
        data: {
          tenantId: f.tenantId,
          key: 'GPS_EXPORT',
          name: 'GPS export',
          status: 'ACTIVE',
          dataScope: 'REPORTING_SUBTREE',
          permissionKeys: ['report.export.run'],
          calculatedChannel: 'WEB',
          confirmedChannel: 'WEB',
        },
      });
      await h.owner.userRole.create({ data: { tenantId: f.tenantId, userId: leadId, roleId: exporter.id } });
      await h.owner.tenant.update({ where: { id: f.tenantId }, data: { authzVersion: { increment: 1 } } });
      try {
        const v = await h.app
          .get(PrismaService)
          .withTenant(f.tenantId, (tx) => h.app.get(ExportAccessService).viewer(tx, f.tenantId, leadId));
        if ('code' in v) throw new Error(v.code);
        // as the export job reads: with the person's scopes of now (ExportAccessService.as)
        const asked = async (alsoKeys?: string[]) =>
          (
            await h.app.get(ExportAccessService).as(v, () =>
              h.app.get(TargetFigures).read({
                auth: v.auth,
                authz: v.authz,
                modules: v.modules,
                subject: { kind: 'NODE', id: x },
                periodId: f.periods.week,
                types: [{ code: 'KM', kpiKey: KM }],
                kpis: false,
                ...(alsoKeys ? { alsoKeys } : {}),
              }),
            )
          )?.items.get('KM');
        // the screen: the frozen actual of the node, everybody counts
        expect(await asked()).toEqual({ target: 120, planned: null, actual: 48, gap: 72, achievementPct: 40 });
        // the file: the export key reaches only the team, so its part today, against the frozen target
        expect(await asked(['report.export.run'])).toEqual({
          target: 120,
          planned: null,
          actual: 30,
          gap: null,
          achievementPct: null,
          reason: 'PARTIAL',
          hiddenPeople: true,
          closedValueAvailable: false,
        });

        // RPT-23 says the same: rows of the achievement route, the file with the export key as a key of every figure
        const input: object = {
          filters: { period: { from: FIX.from, to: FIX.to }, nodeId: x, target_type: ['KM'] },
          columns: ['subject', 'target', 'actual', 'gap', 'achievement_pct', 'frozen'],
        };
        const row = (rows: Rpt23['rows']) => {
          const r = rows.find((o) => o.key === `NODE:${x}:KM`)!;
          return { ...r.cells, subject: (r.cells.subject as { name: string }).name, reasons: r.reasons ?? {} };
        };
        const logged = () =>
          h.owner.locationAccessAudit.findMany({ where: { tenantId: f.tenantId, kind: 'DISTANCE_VIEW' } });
        const seen = new Set((await logged()).map((r) => r.id));
        const screen = await h
          .http()
          .post('/api/v1/reports/RPT-23/run')
          .set(lead.headers)
          .send({ pageSize: 50, ...input });
        expect(screen.status, JSON.stringify(screen.body)).toBe(200);
        // the page writes the access log of the distance it shows, as the caller
        const onPage = (await logged()).filter((r) => !seen.has(r.id));
        expect(onPage.length).toBeGreaterThan(0);
        expect(new Set(onPage.map((r) => r.actorUserId))).toEqual(new Set([leadId]));
        const shown = screen.body.data as Rpt23;
        expect(row(shown.rows)).toEqual({
          subject: 'GX',
          target: '120.00',
          actual: '48.00',
          gap: '72.00',
          achievement_pct: '40.00',
          frozen: true,
          reasons: {},
        });
        // the chosen node's own figures are the totals, and they name it
        expect(shown.totals.cells).toMatchObject({ subject: { kind: 'NODE', id: x }, actual: '48.00' });
        const before = new Set((await logged()).map((r) => r.id));
        const file = await reportFile(h, { tenantId: f.tenantId, userId: leadId }, 'RPT-23', input, 2);
        // reading a file writes nothing: whose distance it holds comes with it, for the one entry at its end (P11-B193)
        expect((await logged()).filter((r) => !before.has(r.id))).toEqual([]);
        expect(file.located.filter((id) => id !== leadId)).toEqual([p.A]);
        expect(row(file.rows)).toEqual({
          subject: 'GX',
          target: '120.00',
          actual: '30.00',
          gap: null,
          achievement_pct: null,
          // the kept value is not the one shown (P11-B223)
          frozen: false,
          reasons: { gap: 'PARTIAL', achievement_pct: 'PARTIAL' },
        });
        expect(file.totals.people).toHaveLength(2);
        expect(file.totals).toMatchObject({
          cells: { actual: '30.00', gap: null },
          hidden: true,
          // somebody is missing, the figures do not say why
          hiddenWhy: null,
          // whose work is in the node's figures, as far as the export key opens them: B and D have no place any more
          people: expect.arrayContaining([p.A, p.C]),
          behind: [p.A],
          structureChanged: false,
        });
      } finally {
        // the role stays (its history refers to it); without its holder it opens nothing
        await h.owner.userRole.deleteMany({ where: { roleId: exporter.id } });
        await scope('REPORTING_SUBTREE', KEYS);
      }
    });
  });

  describe('a node target and a scope with a depth (§2.8)', () => {
    const ask = (id: string) => ({
      codes: ['target_achievement_pct', 'gap'],
      targetType: 'DEEP',
      period: { periodId: f.periods.week },
      subject: { kind: 'NODE', id },
    });
    const root = () => f.nodes.root;
    const north = () => f.nodes.north;
    const south = () => f.nodes.south;

    beforeAll(async () => {
      const { tenantId } = f;
      const list = await h.owner.masterList.findFirstOrThrow({ where: { tenantId, key: 'target_type' } });
      await h.owner.masterValue.create({
        data: {
          tenantId,
          listId: list.id,
          code: 'DEEP',
          labels: { en: 'Visits' },
          metadata: { kpiKey: VISITS, unit: 'COUNT' },
        },
      });
      const w = await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId, key: 'target', isPublished: true },
      });
      const common = { tenantId, periodId: f.periods.week, typeCode: 'DEEP', status: 'PUBLISHED' };
      for (const [nodeId, value] of [
        [root(), 120],
        [north(), 60],
        [south(), 40],
        [x, 20],
      ] as const)
        await h.owner.target.create({ data: { ...common, nodeId, value, workflowVersion: w.version } });
    });
    afterAll(async () => {
      await h.owner.kpiSnapshot.deleteMany({ where: { tenantId: f.tenantId, kpiCode: VISITS } });
      await h.owner.role.update({ where: { id: roleId }, data: { scopeMaxDepth: null } });
      await h.owner.userRole.deleteMany({ where: { userId: leadId, roleId: { not: roleId } } });
      await h.owner.nodeUserAssignment.updateMany({ where: { userId: leadId }, data: { nodeId: x } });
      await scope('REPORTING_SUBTREE', KEYS);
    });

    it.each(['a manager with depth 1', 'a dashboard for everybody, visits with depth 1'])(
      '%s: no percentage, no gap and no frozen figure of the people below',
      async (who) => {
        await h.owner.kpiSnapshot.deleteMany({ where: { tenantId: f.tenantId, kpiCode: VISITS } });
        await h.owner.nodeUserAssignment.updateMany({ where: { userId: leadId }, data: { nodeId: root() } });
        await h.owner.role.update({ where: { id: roleId }, data: { scopeMaxDepth: 1 } });
        const SURFACES = ['dashboard.team.view', 'dashboard.org.view', 'report.standard.view'];
        const everybody = who.startsWith('a dashboard');
        await scope('REPORTING_SUBTREE', everybody ? KEYS.filter((k) => !SURFACES.includes(k)) : KEYS);
        if (everybody) {
          const all = await h.owner.role.create({
            data: {
              tenantId: f.tenantId,
              key: 'GPS_BOARD',
              name: 'GPS board',
              status: 'ACTIVE',
              dataScope: 'ORG',
              permissionKeys: ['dashboard.org.view'],
              calculatedChannel: 'WEB',
              confirmedChannel: 'WEB',
            },
          });
          await h.owner.userRole.create({ data: { tenantId: f.tenantId, userId: leadId, roleId: all.id } });
          await scope('REPORTING_SUBTREE');
        }

        const check = async (frozen: boolean) => {
          // 17 of the 27 visits are done within the depth; 17 ÷ 120 would be a wrong 14.17 %
          expect((await values(admin, ask(root()))).items.map(show)).toEqual(['22.50', '93.00']);
          const mine = await values(lead, ask(root()));
          expect(mine.items.map(show)).toEqual(['PARTIAL', 'PARTIAL']);
          expect(mine.items[0]).toMatchObject({ numerator: '17.00', denominator: '120.00' });
          expect(mine.items[0]!.closedValueAvailable).toBe(frozen ? false : undefined);
          // the same for every node, also for one with nobody below it: the word itself tells nothing
          const rows = await parts(lead, { ...ask(root()), by: 'CHILD_NODES' });
          const all = await parts(admin, { ...ask(root()), by: 'CHILD_NODES' });
          const having = rows.rows.filter((r) => [north(), south(), x].includes((r.key as { id: string }).id));
          expect(having).toHaveLength(3); // the others have no target
          for (const r of having) expect(r.values.map(show), r.key.name).toEqual(['PARTIAL', 'PARTIAL']);
          expect(rows.totals.map(show)).toEqual(['PARTIAL', 'PARTIAL']);
          const total = (a: typeof rows) => Number(a.totals[0]!.numerator);
          expect([total(rows), total(all)]).toEqual([17, 27]);
          expect(rows.totals[0]!.denominator).toBe('120.00');
          // B4b: the targets API with the depth (P11-K70): the whole node's target, the actual within the depth
          expect(await achievement(admin, root(), 'DEEP')).toEqual({
            target: 120,
            actual: 27,
            gap: 93,
            achievementPct: 22.5,
          });
          expect(await achievement(lead, root(), 'DEEP')).toEqual({
            target: 120,
            actual: 17,
            gap: null,
            achievementPct: null,
            reason: 'PARTIAL',
            ...(frozen ? { closedValueAvailable: false } : {}),
          });
        };
        await check(false);
        const live = async (id: string) => Number((await values(admin, ask(id))).items[0]!.numerator);
        const frozen = { tenantId: f.tenantId, periodId: f.periods.week, kpiCode: VISITS, subjectKind: 'NODE' };
        await h.owner.kpiSnapshot.createMany({
          data: [
            { ...frozen, frozen: true, subjectId: root(), targetValue: 120, actualValue: 27 },
            { ...frozen, frozen: true, subjectId: north(), targetValue: 60, actualValue: await live(north()) },
            { ...frozen, frozen: true, subjectId: south(), targetValue: 40, actualValue: await live(south()) },
            { ...frozen, frozen: true, subjectId: x, targetValue: 20, actualValue: 10 },
          ],
        });
        await check(true);
      },
    );
  });

  describe('every route shows one person the same number (§2.8b, group c)', () => {
    const formula = {
      kind: 'RATIO',
      numerator: { distance_km: 1 },
      denominator: { completed_visits: 1 },
      scale: 1,
    };
    const next = { from: '2027-01-11', to: '2027-01-17' };
    afterEach(async () => {
      await h.owner.userRole.deleteMany({ where: { userId: leadId, roleId: { not: roleId } } });
      await h.owner.nodeUserAssignment.updateMany({ where: { userId: leadId }, data: { nodeId: x } });
      await h.owner.role.update({
        where: { id: roleId },
        data: { calculatedChannel: 'WEB', confirmedChannel: 'WEB' },
      });
      await scope('REPORTING_SUBTREE', KEYS);
    });
    /** Distance of team X in the week, by every way that this module has. */
    const routes = async (s: WebSession) => ({
      value: show((await values(s, { codes: [KM] })).items[0]),
      month: show((await values(s, { codes: [KM], period: { from: MON, to: '2027-01-31' } })).items[0]),
      byDay: show((await parts(s, { codes: [KM], by: 'DAY' })).totals[0]),
      byNode: show((await parts(s, { codes: [KM], by: 'CHILD_NODES' })).totals[0]),
      filter: show((await values(s, { codes: [KM], subject: undefined, filters: { nodeId: x } })).items[0]),
      point: (await values(s, { codes: [KM], bucket: 'WEEK' })).items[0]!.trend![0]!.value,
      previous: (await values(s, { codes: [KM], period: next, compare: 'PREVIOUS' })).items[0]!.previous,
      target: (await values(s, { codes: ['target_achievement_pct'], targetType: 'KM' })).items[0]!.numerator,
    });
    const phone = async (s: { headers: Record<string, string> }) => {
      const r = await h
        .http()
        .post('/api/v1/mobile/kpis/values')
        .set(s.headers)
        .send({ codes: [KM], subject: team(), period: week });
      return r.status === 200 ? show((r.body.data as Answer).items[0]) : r.status;
    };
    const preview = async (s: WebSession) =>
      show(
        (
          (
            await send(
              'post',
              '/admin/kpi-definitions/preview',
              { unit: 'DISTANCE', formula, subject: team(), period: week },
              s,
            )
          ).body.data as Answer
        ).items[0],
      );

    it('manager and organization', async () => {
      await h.owner.kpiSnapshot.deleteMany({ where: { subjectId: { in: [x, x1] }, kpiCode: KM } });
      const mine = await routes(lead);
      const all = await routes(admin);
      expect(mine).toEqual({
        value: '30.00*',
        month: '30.00*',
        byDay: '30.00*',
        byNode: '30.00*',
        filter: '30.00*',
        point: '30.00',
        previous: '10.00', // of the running week: its Monday, 10 and 5 km
        target: '30.00',
      });
      expect(all).toEqual({
        value: '46.00',
        month: '46.00',
        byDay: '46.00',
        byNode: '46.00',
        filter: '46.00',
        point: '46.00',
        previous: '15.00',
        target: '46.00',
      });
      // the phone asks its own route, with a session of its own
      await h.owner.role.update({
        where: { id: roleId },
        data: { calculatedChannel: 'BOTH', confirmedChannel: 'BOTH' },
      });
      await scope('REPORTING_SUBTREE', [...KEYS, 'portal.mobile.access']);
      const mobile = await login(h, f.T.code, '9876543211');
      expect(await phone(mobile)).toBe('30.00*');
      // distance ÷ visits: the saved definition and its preview
      for (const s of [lead, admin])
        expect(await preview(s)).toBe(show((await values(s, { codes: [PER_VISIT] })).items[0]));
      await scope('REPORTING_SUBTREE', KEYS);
    });

    it('a filter for a place of only hidden people shows no number, and no difference shows one', async () => {
      const r = await values(lead, { codes: [KM, VISITS], filters: { nodeId: x2 } });
      expect(cells(r.items)).toEqual({ [KM]: 'SCOPE*', [VISITS]: '4.00' });
      const rest = await values(lead, { codes: [KM], filters: { nodeId: x1 } });
      expect(cells(rest.items)).toEqual({ [KM]: '30.00' });
    });

    it('a score with tracked time: its GPS component counts the open people, and never a score without it', async () => {
      const labels = { en: 'x', hi: 'x', mr: 'x' };
      const score = { kind: 'COMPOSITE', components: { [TRACK]: 50, x_done_pct: 50 }, scale: 1 };
      const done = {
        kind: 'RATIO',
        numerator: { completed_visits: 1 },
        denominator: { completed_visits: 1 },
        scale: 100,
      };
      for (const [code, formula] of [
        ['x_done_pct', done],
        ['x_gps_score', score],
      ] as const) {
        const r = await send('post', '/admin/kpi-definitions', { code, labels, unit: 'PERCENT', formula });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      const ask = { codes: ['x_gps_score'] };
      expect(cells((await values(admin, ask)).items)).toEqual({ x_gps_score: '77.68' }); // (55.357… + 100) ÷ 2
      expect(cells((await values(lead, ask)).items)).toEqual({ x_gps_score: '79.17*' }); // (58.333… + 100) ÷ 2
      const hidden = await values(lead, { ...ask, subject: { kind: 'NODE', id: x2 } });
      expect(cells(hidden.items)).toEqual({ x_gps_score: 'SCOPE*' });
      expect(hidden.items[0]).not.toHaveProperty('missingComponents');
    });

    it('a component with a smaller depth on another key limits the whole score', async () => {
      const { tenantId } = f;
      const near = await h.owner.role.create({
        data: {
          tenantId,
          key: 'GPS_NEAR',
          name: 'GPS near',
          status: 'ACTIVE',
          dataScope: 'REPORTING_SUBTREE',
          scopeMaxDepth: 1,
          permissionKeys: ['gps.timeline.view'],
          calculatedChannel: 'WEB',
          confirmedChannel: 'WEB',
        },
      });
      await h.owner.userRole.create({ data: { tenantId, userId: leadId, roleId: near.id } });
      await h.owner.nodeUserAssignment.updateMany({ where: { userId: leadId }, data: { nodeId: f.nodes.root } });
      await scope(
        'REPORTING_SUBTREE',
        KEYS.filter((k) => k !== 'gps.timeline.view'),
      );
      // from Root only North and South are within depth 1: team X counts in neither component of the score
      const ask = { codes: ['x_gps_score', TRACK, 'x_done_pct'], subject: { kind: 'NODE', id: f.nodes.root } };
      const [mine, all] = [await values(lead, ask), await values(admin, ask)];
      const of = (a: Answer, code: string) => a.items.find((i) => i.code === code)!;
      expect(of(mine, 'x_done_pct')).toMatchObject({ value: '100.00', denominator: '27.00' });
      expect(Number(of(mine, TRACK).denominator)).toBe(Number(of(all, TRACK).denominator) - 280);
      expect(Number(of(mine, 'x_gps_score').value)).toBeCloseTo((Number(of(mine, TRACK).value) + 100) / 2, 1);
    });
  });

  describe('the access log', () => {
    const rows = () =>
      h.owner.locationAccessAudit.findMany({
        where: { tenantId: f.tenantId, kind: 'DISTANCE_VIEW' },
        orderBy: { at: 'asc' },
      });
    const during = async (run: () => Promise<unknown>) => {
      const before = new Set((await rows()).map((r) => r.id));
      await run();
      return (await rows()).filter((r) => !before.has(r.id));
    };

    it('the targets API: one row per answer, with the people behind the node actual (B4b)', async () => {
      const [row, ...more] = await during(() => achievement(lead, x, 'KM'));
      expect(more).toEqual([]);
      expect(row).toMatchObject({ actorUserId: leadId, subjectUserId: null, subjectUserIds: [p.A], subjects: 1 });
    });

    it('one person: a row with the person', async () => {
      const [row, ...more] = await during(() => values(lead, { codes, subject: { kind: 'USER', id: p.A } }));
      expect(more).toEqual([]);
      expect(row).toMatchObject({ actorUserId: leadId, subjectUserId: p.A, subjectUserIds: [], subjects: 1 });
      const [filter] = await during(() => values(lead, { codes, filters: { userId: p.A } }));
      expect(filter).toMatchObject({ subjectUserId: p.A, subjects: 1 });
    });

    it('a list: the people with a value, without the caller; a figure of one person: that person', async () => {
      const [list, ...more] = await during(() => parts(lead, { by: 'PEOPLE', codes: [KM] }));
      expect(more).toEqual([]);
      expect(list).toMatchObject({ subjectUserId: null, subjects: 2 });
      expect([...list!.subjectUserIds].sort()).toEqual([p.A, p.C].sort());
      const [node] = await during(() => values(lead, { codes: [KM] }));
      expect(node).toMatchObject({ subjectUserId: null, subjectUserIds: [p.A], subjects: 1 });
    });

    it('sorted by value, on several pages: only the people of the page shown (P11-C60)', async () => {
      const sort = { by: 'VALUE', code: KM, dir: 'DESC' };
      const seen = async (by: 'PEOPLE' | 'DAY', page: number) => {
        let row = '';
        const log = await during(async () => {
          const r = await parts(admin, { by, codes: [KM], sort, page, pageSize: 1 });
          row = Object.entries(column(r)).flat().join(' ');
        });
        return [row, ...log.flatMap((l) => l.subjectUserIds)];
      };
      expect(await seen('PEOPLE', 1)).toEqual(['Gps A 30.00', p.A]);
      expect(await seen('PEOPLE', 2)).toEqual(['Gps B 16.00', p.B]);
      expect(await seen('PEOPLE', 3)).toEqual(['Gps C 0.00', p.C]); // 0.00 is a value
      expect(await seen('DAY', 1)).toEqual([`${WED} 16.00`]); // two people behind it: nobody is named
      expect(await seen('DAY', 3)).toEqual([`${THU} 8.00`, p.A]);
      expect(await seen('DAY', 4)).toEqual([`${TUE} 7.00`, p.B]);
    });

    it('the total of targets over child nodes: one person behind it is named, also beside a node where nobody drove', async () => {
      const { tenantId } = f;
      const body = { treeKey: 'ORG_REPORTING', parentId: x, code: 'GX3', name: 'GX3', reason: 'test' };
      const add = await send('post', '/admin/hierarchy/nodes', body);
      expect(add.status, JSON.stringify(add.body)).toBeLessThan(300);
      const x3 = add.body.data.id as string;
      await h.owner.hierarchyClosureHistory.updateMany({
        where: { tenantId, descendantId: x3 },
        data: { validFrom: D('2026-11-01') },
      });
      const like = await h.owner.target.findFirstOrThrow({ where: { tenantId, nodeId: x2, typeCode: 'KM' } });
      const { periodId, typeCode, status, workflowVersion } = like;
      await h.owner.target.create({
        data: { tenantId, periodId, typeCode, status, workflowVersion, nodeId: x3, value: 10 },
      });
      // GX2 without a target: its people are left out, and the total would have no value
      await h.owner.target.update({ where: { id: like.id }, data: { deletedAt: new Date() } });
      const ask = { codes: ['target_achievement_pct'], targetType: 'KM', period: { periodId }, by: 'CHILD_NODES' };
      const last = async () => {
        let page!: Parts;
        const log = await during(async () => {
          page = await parts(lead, { ...ask, page: 3, pageSize: 1 });
        });
        expect(page.rows.map((r) => r.key.name)).toEqual(['GX3']);
        return [page.totals[0]!.numerator, ...log.flatMap((l) => l.subjectUserIds)];
      };
      expect(await last()).toEqual(['30.00', p.A]); // GX1: only A drove
      await fact(p.C!, x1, THU, [3, 45, 60, 2]);
      expect(await last()).toEqual(['33.00']); // GX1: A and C, nobody is named
      await fact(p.C!, x1, THU, [0, 45, 60, 2]);
      await h.owner.target.update({ where: { id: like.id }, data: { deletedAt: null } });
    });

    it('no row for a team, for my own figures, for other figures and for an answer without a value', async () => {
      expect(await during(() => values(admin, { codes: [KM] }))).toEqual([]);
      expect(await during(() => values(lead, { codes, subject: { kind: 'ME' } }))).toEqual([]);
      expect(await during(() => values(lead, { codes: [VISITS], subject: { kind: 'USER', id: p.A } }))).toEqual([]);
      expect(await during(() => values(lead, { codes: [KM], subject: { kind: 'NODE', id: x2 } }))).toEqual([]);
    });

    it('the frozen actual of a target of one person writes a row too', async () => {
      const { tenantId } = f;
      const base = await h.owner.target.findFirstOrThrow({ where: { tenantId, nodeId: x1, typeCode: 'KM' } });
      await h.owner.targetAllocation.create({ data: { tenantId, targetId: base.id, userId: p.A!, value: 50 } });
      await h.owner.kpiSnapshot.create({
        data: {
          tenantId,
          periodId: base.periodId,
          kpiCode: KM,
          subjectKind: 'USER',
          subjectId: p.A!,
          frozen: true,
          targetValue: 50,
          actualValue: 25,
        },
      });
      const ask = { codes: ['target_achievement_pct'], targetType: 'KM', subject: { kind: 'USER', id: p.A } };
      let shown = '';
      const [row, ...more] = await during(async () => {
        shown = show((await values(lead, ask)).items[0]);
      });
      expect(shown).toBe('50.00'); // the frozen 25, not the 30 of today
      expect(more).toEqual([]);
      expect(row).toMatchObject({ actorUserId: leadId, subjectUserId: p.A, subjects: 1 });
    });

    it('who looked at one person finds the lists too, says only how many, and refuses a person outside the scope', async () => {
      const ask = (s: WebSession, id: string) =>
        h.http().get(`/api/v1/admin/tracking/access-audit?subjectUserId=${id}&pageSize=100`).set(s.headers);
      const r = await ask(admin, p.C!);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const list = r.body.data as Record<string, unknown>[];
      expect(list.some((o) => o.subjects === 2 && o.subjectUserId === null)).toBe(true);
      expect(JSON.stringify(list)).not.toContain(p.C);
      expect((await ask(admin, randomUUID())).status).toBe(404);
      await scope('REPORTING_SUBTREE', [...KEYS, 'audit.log.view']);
      expect((await ask(lead, f.users.A)).status).toBe(404);
      expect((await ask(lead, p.C!)).status).toBe(200);
      await scope('REPORTING_SUBTREE', KEYS);
    });
  });
});
