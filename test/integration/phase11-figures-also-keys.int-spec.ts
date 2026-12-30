import { vi } from 'vitest';
import type { AuthContext } from '../../src/common/decorators/auth-context.js';
import { RequestContext } from '../../src/common/context/request-context.js';
import { KpiBreakdownRequest, KpiValuesRequest } from '../../src/contracts/insights.js';
import { KpiBreakdownService } from '../../src/insights/kpi/breakdown.js';
import type { FigureOptions } from '../../src/insights/kpi/figures.service.js';
import { KpiValuesService } from '../../src/insights/kpi/values.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { AuthzService, type EffectiveAuthz } from '../../src/rbac/authz.service.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { subjectOf as subjectIn } from '../fixtures/kpi-fix-expected.js';
import { addFixTargets, addFixViewer, addKpiFixB3c, buildKpiFix, FIX, type KpiFix } from '../fixtures/kpi-fix.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

type Value = { code: string; value: string | null; reason?: string; hiddenPeople?: true };
type Row = { key: { kind: string; id?: string; name?: string }; values: Value[] };

/**
 * `FigureOptions.alsoKeys` (PHASE11_CONTRACT §4.2c, §6.1, P11-C84): the files of RPT-14, 16, 17 and 23 are made of
 * figures, so the export keys are keys of every figure. A person who sees the organization and may export only for
 * their own team gets in a file exactly what the manager of that team sees on the screen: rows, totals, a node's own
 * figures and `hiddenPeople`. Without the option nothing changes.
 */
const KEYS = [
  'portal.org.access',
  'dashboard.org.view',
  'dashboard.team.view',
  'visit.record.view',
  'plan.record.view',
  'customer.record.view',
  'att.record.view',
  'gps.timeline.view',
  'target.record.view',
];
const EXPORT = { alsoKeys: ['report.export.run'] } satisfies FigureOptions;

describeDb('Phase 11 B7b — export keys as keys of every figure (alsoKeys)', () => {
  let h: Harness;
  let f: KpiFix;
  /** Sees the organization, may export for the own team (North) */
  let wide = '';
  /** The manager of North: the screen the file must equal */
  let team = '';
  /** Sees the organization and holds no export key */
  let none = '';
  /** Sees and exports the organization */
  let orgx = '';

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KAK',
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, _m, path, body) =>
        h
          .http()
          .post(`/api/v1${path}`)
          .set({ ...s.headers, 'Idempotency-Key': crypto.randomUUID() })
          .send(body),
    );
    await addKpiFixB3c(h, f);
    await addFixTargets(h, f);
    await h.app
      .get(InsightsFactsJob)
      .runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));
    const north: [string, string][] = [['ORG_REPORTING', f.nodes.north]];
    wide = await addFixViewer(h, f, {
      name: 'Wide',
      mobile: '9000020001',
      places: north,
      grants: [
        { scope: 'ORG', keys: KEYS },
        { scope: 'REPORTING_SUBTREE', keys: ['report.export.run'] },
      ],
    });
    team = await addFixViewer(h, f, {
      name: 'Team',
      mobile: '9000020002',
      places: north,
      grants: [{ scope: 'REPORTING_SUBTREE', keys: [...KEYS, 'report.export.run'] }],
    });
    orgx = await addFixViewer(h, f, {
      name: 'Org exporter',
      mobile: '9000020004',
      places: north,
      grants: [{ scope: 'ORG', keys: [...KEYS, 'report.export.run'] }],
    });
    none = await addFixViewer(h, f, {
      name: 'None',
      mobile: '9000020003',
      places: north,
      grants: [{ scope: 'ORG', keys: KEYS }],
    });
  }, 180_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  /** The person's keys and scopes as the guards of a request would put them, then the service. */
  const as = async <T>(
    userId: string,
    fn: (auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>) => Promise<T>,
  ): Promise<T> => {
    const tenant = await h.owner.tenant.findUniqueOrThrow({ where: { id: f.tenantId } });
    const authz = await h.app
      .get(PrismaService)
      .withTenant(tenant.id, (tx) => h.app.get(AuthzService).resolve(tx, tenant, userId));
    const modules = new Set(await h.app.get(EntitlementService).enabledModules(tenant));
    const auth: AuthContext = { tenantId: tenant.id, tenantCode: tenant.code, userId, sessionId: '' };
    return RequestContext.run(
      {
        requestId: 'also-keys',
        tenantId: tenant.id,
        tenantCode: tenant.code,
        userId,
        dataScope: authz.dataScope,
        scopes: authz.scopes,
        roleKeys: authz.roles.map((r) => r.key),
      },
      () => fn(auth, authz, modules),
    );
  };
  const period = { from: FIX.from, to: FIX.to };
  const parts = (userId: string, body: object, opts: FigureOptions = {}) =>
    as(userId, async (auth, authz, modules) => {
      const input = KpiBreakdownRequest.parse({ period, ...body });
      return await h.app.get(KpiBreakdownService).breakdown(auth, authz, modules, input, opts);
    });
  const values = (userId: string, body: object, opts: FigureOptions = {}) =>
    as(userId, async (auth, authz, modules) => {
      const input = KpiValuesRequest.parse({ period, ...body });
      return await h.app.get(KpiValuesService).values(auth, authz, modules, input, opts);
    });
  /** Rows as names and values, by name (the own row of each viewer stands first on its screen). */
  const names = (rows: readonly { key: object }[]) => rows.map((r) => (r.key as Row['key']).name);
  const shown = (rows: readonly Row[]) =>
    rows.map((r) => [r.key.name, ...r.values.map((v) => v.value ?? v.reason)].join(' ')).sort();
  const north = () => subjectIn(f, 'north');
  const people = { by: 'PEOPLE', codes: ['planned_visits', 'completed_visits'] };

  it('rows: only the people of the own team, as the team’s manager sees them', async () => {
    const file = await parts(wide, { ...people, subject: north() }, EXPORT);
    const screen = await parts(team, { ...people, subject: north() });
    expect(shown(file.rows)).toEqual(shown(screen.rows));
    expect(names(file.rows)).not.toContain('Person C');
    // without the option: the screen of the organization, C's days in North are a row
    const all = await parts(wide, { ...people, subject: north() });
    expect(names(all.rows)).toContain('Person C');
  });

  it('totals: those of the people the file may hold, not of the whole node', async () => {
    const file = await parts(wide, { ...people, subject: north() }, EXPORT);
    const screen = await parts(team, { ...people, subject: north() });
    const all = await parts(wide, { ...people, subject: north() });
    expect(file.totals).toEqual(screen.totals);
    expect(file.totals[0]!.value).toBe('15.00');
    expect(all.totals[0]!.value).not.toBe(file.totals[0]!.value);
  });

  it('report.export.run on ORG: the file equals the organization’s screen (rows, totals, a node’s own figures)', async () => {
    const file = await parts(orgx, { ...people, subject: north() }, EXPORT);
    const screen = await parts(orgx, { ...people, subject: north() });
    expect(shown(file.rows)).toEqual(shown(screen.rows));
    expect(names(file.rows)).toContain('Person C');
    expect(file.totals).toEqual(screen.totals);
    const codes = ['visit_adherence_pct', 'distance_travelled'];
    const fileValues = await values(orgx, { codes, subject: north() }, EXPORT);
    const screenValues = await values(orgx, { codes, subject: north() });
    expect(fileValues.items).toEqual(screenValues.items);
    // everybody's distance counts, as on the organization's screen
    expect(fileValues.items[1]!.value).not.toBe('66.50');
  });

  it('a node’s own figures (totals.cells.node of a report) follow the export scope as well', async () => {
    const codes = ['visit_adherence_pct', 'distance_travelled'];
    const file = await values(wide, { codes, subject: north() }, EXPORT);
    const screen = await values(team, { codes, subject: north() });
    expect(file.items).toEqual(screen.items);
    // the distance only of people open today with every key: the export key's scope counts too
    expect(file.items.map((v) => v.value)).toEqual(['63.16', '66.50']);
    const all = await values(wide, { codes, subject: north() });
    expect(all.items[1]!.value).not.toBe('66.50');
    // the organization and other nodes are not in the export scope; without a subject the own node is used
    await expect(values(wide, { codes, subject: { kind: 'ORG' } }, EXPORT)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(values(wide, { codes, subject: subjectIn(f, 'south') }, EXPORT)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await values(wide, { codes }, EXPORT)).subject).toMatchObject({ kind: 'NODE', id: f.nodes.north });
    expect((await values(wide, { codes })).subject).toMatchObject({ kind: 'ORG' });
  });

  it('hiddenPeople: said when the export scope leaves out people who worked in the node', async () => {
    const file = await parts(wide, { ...people, subject: north() }, EXPORT);
    const screen = await parts(team, { ...people, subject: north() });
    expect(screen.hiddenPeople).toBe(true);
    expect(file.hiddenPeople).toBe(true);
    expect((await parts(wide, { ...people, subject: north() })).hiddenPeople).toBeUndefined();
  });

  it('a TARGET figure follows the export keys: the file is the team’s screen, an ORG exporter’s the organization’s', async () => {
    const visits = await h.owner.masterValue.findMany({
      where: { tenantId: f.tenantId, list: { key: 'target_type' } },
    });
    const targetType = visits.find((x) => (x.metadata as { kpiKey?: string }).kpiKey === 'completed_visits')!.code;
    const ask = { codes: ['target_achievement_pct'], targetType, period: { periodId: f.periods.week } };
    const file = await values(wide, { ...ask, subject: north() }, EXPORT);
    const screen = await values(team, { ...ask, subject: north() });
    expect(file.items).toEqual(screen.items);
    expect(file.items).toHaveLength(1);
    await expect(values(wide, { ...ask, subject: { kind: 'ORG' } }, EXPORT)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await values(orgx, { ...ask, subject: { kind: 'ORG' } }, EXPORT)).items).toEqual(
      (await values(orgx, { ...ask, subject: { kind: 'ORG' } })).items,
    );
    // without the export key the target is not a figure of the file
    const own = await values(none, { ...ask, subject: { kind: 'ME' } }, EXPORT);
    expect(own.omitted).toEqual([{ code: 'target_achievement_pct', reason: 'PERMISSION' }]);
  });

  it('by CHILD_NODES: the nodes of the export scope only; the organization’s top nodes are no file of a team', async () => {
    const ask = { by: 'CHILD_NODES', codes: ['planned_visits', 'completed_visits'] };
    const root = { kind: 'NODE', id: f.nodes.root };
    const top = await parts(wide, { ...ask, subject: root });
    expect(names(top.rows)).toEqual(expect.arrayContaining(['North', 'South']));
    await expect(parts(wide, { ...ask, subject: root }, EXPORT)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(parts(wide, { ...ask, subject: { kind: 'ORG' } }, EXPORT)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const file = await parts(wide, { ...ask, subject: north() }, EXPORT);
    const screen = await parts(team, { ...ask, subject: north() });
    expect(shown(file.rows)).toEqual(shown(screen.rows));
    expect(file.totals).toEqual(screen.totals);
    const orgFile = await parts(orgx, { ...ask, subject: root }, EXPORT);
    expect(shown(orgFile.rows)).toEqual(shown((await parts(orgx, { ...ask, subject: root })).rows));
    expect(names(orgFile.rows)).toEqual(expect.arrayContaining(['North', 'South']));
  });

  it('an export key that is not held opens nothing (it never counts as the own scope)', async () => {
    const codes = ['planned_visits'];
    await expect(values(none, { codes, subject: north() }, EXPORT)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const own = await values(none, { codes, subject: { kind: 'ME' } }, EXPORT);
    expect(own.items).toEqual([]);
    expect(own.omitted).toEqual([{ code: 'planned_visits', reason: 'PERMISSION' }]);
    expect((await values(none, { codes, subject: north() })).items).toHaveLength(1);
  });
});
