import { vi } from 'vitest';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { D, figureOrg, type FigureOrg, show } from '../fixtures/figure-org.js';
import { addFixViewer, FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const [KM, COMPLIANCE, DONE] = ['distance_travelled', 'tracking_compliance_pct', 'completed_visits'];
const NOV = { from: '2026-11-01', to: '2026-11-30' };
const DEC = { from: '2026-12-01', to: '2026-12-31' };

/**
 * Location data after retention emptied the days (PHASE11_CONTRACT §2.6 v2.5): today is 2027-01-11, the organization
 * keeps one month, so the cut is 2026-12-11. November is gone, December is the month of the cut.
 */
describeDb('Phase 11 — figures from the kept months of a node', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  const s: Record<string, WebSession> = {};
  const node = (name: string) => ({ kind: 'NODE', id: o.n[name] });
  const ask = async (body: object, who = admin) =>
    (await o.values(who, { codes: [KM, COMPLIANCE, DONE], subject: node('Team'), period: NOV, ...body })).items.map(
      show,
    );
  const kept = (name: string, month: string, set: Partial<Prisma.KpiNodeMonthUncheckedCreateInput>) =>
    h.owner.kpiNodeMonth.create({
      data: {
        tenantId: o.tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId: o.n[name]!,
        month: D(month),
        people: 6,
        distanceKm: 321.5,
        expectedMinutes: 1000,
        trackedMinutes: 900,
        ...set,
      },
    });

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KNM');
    for (const x of ['Team', 'Part']) await o.node(x, 'Root');
    await o.node('Below', 'Team');
    await o.node('TerrX', 'Area');
    await o.person('Ann', 'Below');
    await h.owner.tenant.update({
      where: { id: o.tenantId },
      data: {
        createdAt: new Date('2024-01-01T06:00:00Z'),
        policyDefaults: { gps: { summaryRetentionMonths: 1 }, insights: { factsRetentionMonths: 13 } },
      },
    });
    const grants = (scope: 'REPORTING_SUBTREE' | 'ORG', visits: 'REPORTING_SUBTREE' | 'ORG' = scope) => [
      { scope, keys: ['gps.timeline.view'] },
      { scope: visits, keys: FIX_MANAGER_KEYS.filter((k) => k !== 'gps.timeline.view') },
    ];
    const places: [string, string][] = [['ORG_REPORTING', o.n.Team!]];
    await addFixViewer(h, o.f, { name: 'Sub', mobile: '9000007901', places, grants: grants('REPORTING_SUBTREE') });
    await addFixViewer(h, o.f, {
      name: 'Mix',
      mobile: '9000007902',
      places,
      grants: grants('ORG', 'REPORTING_SUBTREE'),
    });
    admin = await o.start();
    s.sub = await webLogin(h, o.f.T.code, '9000007901', DEMO_PASSWORD);
    s.mix = await webLogin(h, o.f.T.code, '9000007902', DEMO_PASSWORD);

    const gone = { distanceKm: null, expectedMinutes: null, trackedMinutes: null, completedVisits: 2 };
    for (const day of ['2026-11-10', '2026-11-20', '2026-12-05']) await o.fact('Ann', 'Below', day, gone);
    const there = { distanceKm: 7, expectedMinutes: 60, trackedMinutes: 30, completedVisits: 1 };
    await o.fact('Ann', 'Below', '2026-12-20', there);
    await kept('Team', NOV.from, {});
    await kept('Team', DEC.from, { distanceKm: 100 });
    await kept('Below', NOV.from, { distanceKm: null });
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('a whole month before the cut, also in a trend; nothing is written about persons in the access log', async () => {
    const logged = () => h.owner.locationAccessAudit.count({ where: { tenantId: o.tenantId } });
    const before = await logged();
    expect(await ask({})).toEqual(['321.50', '90.00', '4.00']);
    expect(await ask({}, s.mix)).toEqual(['321.50', '90.00', '4.00']);
    const period = { from: NOV.from, to: DEC.to };
    const { items } = await o.values(admin, { codes: [KM], subject: node('Team'), period, bucket: 'MONTH' });
    expect(items[0]!.trend!.map(show as never)).toEqual(['321.50', 'RETENTION']);
    expect(show(items[0]!)).toBe('RETENTION');
    expect(await logged()).toBe(before);
  });

  it('the month of the cut has none: its sum minus the days that are left would show the deleted days', async () => {
    expect(await ask({ period: DEC })).toEqual(['RETENTION', 'RETENTION', '3.00']);
    expect(await ask({ period: { from: '2026-12-11', to: DEC.to } })).toEqual(['7.00', '50.00', '1.00']);
  });

  it('only whole months, and a measure that was not kept stays unknown', async () => {
    expect(await ask({ period: { ...NOV, to: '2026-11-29' } })).toEqual(['RETENTION', 'RETENTION', '4.00']);
    expect(await ask({ period: { from: '2026-10-01', to: NOV.to } })).toEqual(['RETENTION', 'RETENTION', '4.00']);
    expect(await ask({ subject: node('Below') })).toEqual(['RETENTION', '90.00', '4.00']);
  });

  it('only with organization scope on the location key', async () => {
    expect(await ask({}, s.sub)).toEqual(['RETENTION', 'RETENTION', '4.00']);
  });

  it('no filter, no person, no rows, no other tree, not the organization', async () => {
    const none = ['RETENTION', 'RETENTION', '4.00'];
    expect(await ask({ filters: { nodeId: o.n.Below } })).toEqual(none);
    expect(await ask({ filters: { userId: o.p.Ann } })).toEqual(none);
    expect(await ask({ subject: { kind: 'USER', id: o.p.Ann } })).toEqual(none);
    expect((await ask({ subject: { kind: 'ORG' } }))[0]).toBe('RETENTION');
    const parts = await o.parts(admin, { codes: [KM], subject: node('Team'), period: NOV, by: 'CHILD_NODES' });
    expect([...parts.rows.flatMap((r) => r.values), ...parts.totals].map(show)).toEqual(['RETENTION', 'RETENTION']);
    // the same number in another tree would be found by its id alone
    await h.owner.nodeUserAssignment.create({
      data: {
        ...{ tenantId: o.tenantId, treeKey: 'TERRITORY', nodeId: o.n.TerrX!, userId: o.p.Ann! },
        ...{ isPrimary: true, effectiveFrom: D('2026-11-01') },
      },
    });
    await h.owner.kpiDailyFact.updateMany({
      where: { tenantId: o.tenantId, userId: o.p.Ann },
      data: { territoryNodeId: o.n.TerrX },
    });
    await kept('TerrX', NOV.from, {});
    expect((await ask({ subject: node('TerrX') }))[0]).toBe('RETENTION');
  });

  it('targets: RPT-23 asks for many nodes at once and says the same as the achievement of each alone', async () => {
    const { tenantId } = o;
    const list = await h.owner.masterList.findFirstOrThrow({ where: { tenantId, key: 'target_type' } });
    const typeCode = 'KM_TARGET';
    await h.owner.masterValue.create({
      data: { tenantId, listId: list.id, code: typeCode, labels: { en: 'Distance' }, metadata: { kpiKey: KM } },
    });
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'target', isPublished: true },
    });
    const bounds = { tenantId, kind: 'MONTH', startDate: D(NOV.from) };
    const month =
      (await h.owner.planningPeriod.findFirst({ where: bounds })) ??
      (await h.owner.planningPeriod.create({ data: { ...bounds, endDate: D(NOV.to) } }));
    for (const [name, value] of [
      ['Team', 643],
      ['Below', 100],
    ] as const)
      await h.owner.target.create({
        data: {
          ...{ tenantId, periodId: month.id, nodeId: o.n[name]!, typeCode, value },
          ...{ status: 'PUBLISHED', workflowVersion: wf.version },
        },
      });
    const keys = ['portal.org.access', 'report.standard.view', 'target.record.view', 'gps.timeline.view'];
    await addFixViewer(h, o.f, {
      name: 'Part',
      mobile: '9000007903',
      places: [['ORG_REPORTING', o.n.Team!]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys }],
    });
    const part = await webLogin(h, o.f.T.code, '9000007903', DEMO_PASSWORD);
    const alone = async (who: WebSession, name: string) => {
      const q = `periodId=${month.id}&periodKind=MONTH&nodeId=${o.n[name]}`;
      const r = await h.http().get(`/api/v1/admin/targets/achievement?${q}`).set(who.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      type Item = { typeCode: string; reason?: string } & Record<'actual' | 'gap' | 'achievementPct', number | null>;
      const x = (r.body as { data: { items: Item[] } }).data.items.find((i) => i.typeCode === typeCode)!;
      return [x.actual, x.gap, x.achievementPct].map((v) => (v === null ? x.reason : v.toFixed(2)));
    };
    const together = async (who: WebSession) => {
      const body = { pageSize: 100, filters: { period: NOV } };
      const r = await h.http().post('/api/v1/reports/RPT-23/run').set(who.headers).send(body);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      type Line = {
        cells: Record<string, string | null> & { subject: { id: string } };
        reasons?: Record<string, string>;
      };
      const { rows } = (r.body as { data: { rows: Line[] } }).data;
      const shown = (x: Line) => ['actual', 'gap', 'achievement_pct'].map((k) => x.cells[k] ?? x.reasons?.[k]);
      return Object.fromEntries(rows.map((x) => [x.cells.subject.id, shown(x)]));
    };
    const gone = ['RETENTION', 'RETENTION', 'RETENTION'];
    // the month of Below was kept without its distance
    for (const [who, team] of [
      [admin, ['321.50', '321.50', '50.00']],
      [part, gone],
    ] as const) {
      expect([await alone(who, 'Team'), await alone(who, 'Below')]).toEqual([team, gone]);
      expect(await together(who)).toEqual({ [o.n.Team!]: team, [o.n.Below!]: gone });
    }
  });

  it('days older than the organization keeps its facts are gone, not 0, in the copy of a closed week too', async () => {
    // 13 months: the cut is 2025-12-11. The organization is older; the nodes are not, so nothing happened in them then
    const subject = { kind: 'ORG' };
    const done = async (period: object, more = {}) => (await ask({ subject, period, ...more }))[2];
    expect(await done({ from: '2025-12-11', to: '2025-12-31' })).toBe('0.00');
    expect(await done({ from: '2025-12-10', to: '2025-12-31' })).toBe('RETENTION');
    // before the organization existed nothing happened
    expect(await done({ from: '2023-11-01', to: '2023-11-30' })).toBe('0.00');
    // a closed week across the cut: its copy lost the first three days
    const week = { from: '2025-12-08', to: '2025-12-14' };
    await h.owner.$executeRaw`SELECT ensure_kpi_fact_partitions('2025-12-01'::date, 1)`;
    for (const edition of ['LIVE', 'CLOSED'] as const)
      await o.fact('Ann', 'Below', '2025-12-12', { completedVisits: 5 }, edition);
    await h.owner.planningPeriod.create({
      data: {
        ...{ tenantId: o.tenantId, kind: 'WEEK', status: 'CLOSED', closedAt: new Date('2025-12-15T06:00:00Z') },
        ...{ startDate: D(week.from), endDate: D(week.to) },
      },
    });
    expect(await done(week)).toBe('RETENTION');
  });

  it('the frontier of the backfill comes from its state', async () => {
    const { tenantId } = o;
    // the new place of the test before marks the days, and a request calculates marked days again
    await o.fact('Ann', 'Below', '2026-12-05', { completedVisits: 2 });
    const kpi = await h.owner.kpiDefinition.findFirstOrThrow({ where: { tenantId, code: DONE } });
    const v = await h.owner.kpiVersion.findFirstOrThrow({ where: { kpiId: kpi.id } });
    await h.owner.kpiVersion.update({
      where: { id: v.id },
      data: {
        definition: { ...(v.definition as object), release: 'phase-11' },
        createdAt: new Date('2027-01-06T06:00:00Z'),
      },
    });
    const day = async (d: string) => (await ask({ period: { from: d, to: d } }))[2];
    const state = (data: object) =>
      h.owner.kpiFactState.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });
    await state({ backfillFrom: null, backfillUntil: null, backfillDoneAt: null });
    expect([await day('2026-12-05'), await day('2027-01-05')]).toEqual(['BUILDING', '0.00']);
    await state({ backfillFrom: D('2026-12-05'), backfillUntil: D('2026-11-15') });
    expect([await day('2026-12-05'), await day('2026-12-04'), await day('2026-11-14')]).toEqual([
      ...['2.00', 'BUILDING', 'RETENTION'],
    ]);
    await state({ backfillFrom: D('2026-11-15'), backfillDoneAt: new Date() });
    expect([await day('2026-12-04'), await day('2026-11-14')]).toEqual(['0.00', 'RETENTION']);
  });
});
