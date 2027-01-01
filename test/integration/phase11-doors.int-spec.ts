import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

/**
 * The doors of EVERY route of Phase 11 (BUILD_GUIDE M.2 #2, #5, #7, #8, #13): the routes are read from the published
 * contract, so a new one is in the test without a line here. Who sees what behind the door: `phase11-attack`.
 */
const PATHS =
  /\/(insights|reports|dashboards|kpis|kpi-definitions|mobile\/(dashboard|calendar|map|filter-options)|platform\/(reports|map-settings|system\/status)|admin\/maps|tracking\/route-sharing|visits\/handover-conflicts|me\/leave|tenants\/\{id\}\/map-settings)(\/|$)/;
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type Op = { method: (typeof METHODS)[number]; path: string };
type Answer = { status: number; body: { error?: { code?: string } } };

const contract = JSON.parse(readFileSync(new URL('../../docs/openapi.json', import.meta.url), 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
};
const ops: Op[] = Object.entries(contract.paths)
  .filter(([p]) => PATHS.test(p))
  .flatMap(([path, item]) => METHODS.filter((m) => m in item).map((method) => ({ method, path })));
/**
 * Open to every signed-in person of the organization (§8.2): what they get depends on their keys, card by card and KPI by
 * KPI. The test below looks at what somebody without keys gets. A route that is added to this list needs a reason.
 */
const ANYBODY = [
  'GET /kpis',
  'POST /kpis/values',
  'POST /kpis/breakdown',
  'GET /insights/filter-options',
  'GET /dashboards',
  'GET /dashboards/{key}',
  'POST /dashboards/widgets/{id}/data',
  'PUT /dashboards/{key}/me',
  'GET /insights/calendar',
  'GET /insights/calendar/day',
  'GET /insights/map',
];
/** Of these the phone may use the same route: names of KPIs, and its own dashboards (each channel has its own) */
const BOTH = ANYBODY.filter((x) => /kpis$|dashboards/.test(x));
const nameOf = (o: Op) => `${o.method.toUpperCase()} ${o.path.replace('/api/v1', '')}`;
const platform = (o: Op) => o.path.startsWith('/api/v1/platform/');
const phone = (o: Op) => o.path.startsWith('/api/v1/mobile/');
const web = (o: Op) => !platform(o) && !phone(o);

describeDb('Phase 11 — the doors of every route', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: Record<string, string>;
  let field: Record<string, string>;
  let platformAdmin: Record<string, string>;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'DOOR');
    admin = (await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD)).headers;
    field = (await login(h, A.code)).headers;
    platformAdmin = (await platformLogin(h)).headers;
  }, 120_000);
  afterAll(() => h?.close());

  const call = async (o: Op, headers: Record<string, string>): Promise<Answer> => {
    const url = o.path
      .replace('{code}', o.path.includes('kpi') ? 'completed_visits' : 'RPT-01')
      .replace('{key}', o.path.includes('datasets') ? 'visit' : 'ORG')
      .replace(/\{\w+\}/g, () => randomUUID());
    const r = h
      .http()
      [o.method](url)
      .set({ ...headers, 'Idempotency-Key': randomUUID() });
    return o.method === 'get' ? r : r.send({});
  };
  /** Every route whose answer `right` does not accept, with the answer */
  const wrong = async (which: Op[], headers: Record<string, string>, right: (r: Answer) => boolean) => {
    const out: string[] = [];
    for (const o of which) {
      const r = await call(o, headers);
      if (!right(r)) out.push(`${nameOf(o)} → ${r.status} ${r.body.error?.code ?? ''}`);
    }
    return out;
  };

  it('the contract lists them: platform, web and phone', () => {
    expect(ops.filter(platform).length).toBeGreaterThanOrEqual(9);
    expect(ops.filter(phone).length).toBeGreaterThanOrEqual(10);
    expect(ops.filter(web).length).toBeGreaterThanOrEqual(45);
  });

  it('without a token: 401', async () => {
    expect(await wrong(ops, { 'X-App-Platform': 'web' }, (r) => r.status === 401)).toEqual([]);
  });

  it('an administrator of an organization at the platform, and the platform at an organization: refused', async () => {
    const shut = (r: Answer) => r.status === 401 || r.status === 403;
    expect(await wrong(ops.filter(platform), admin, shut)).toEqual([]);
    expect(
      await wrong(
        ops.filter((o) => !platform(o)),
        platformAdmin,
        shut,
      ),
    ).toEqual([]);
  });

  it('a phone at the web, a browser at the phone: refused', async () => {
    const shut = (r: Answer) => r.status === 401 || r.status === 403;
    const own = ops.filter((o) => web(o) && !BOTH.includes(nameOf(o)));
    expect(await wrong(own, field, shut)).toEqual([]);
    expect(await wrong(ops.filter(phone), admin, shut)).toEqual([]);
  });

  it('an empty request is answered, never a fault of the server', async () => {
    const answered = (r: Answer) => r.status < 500;
    expect(await wrong(ops.filter(web), admin, answered)).toEqual([]);
    expect(await wrong(ops.filter(phone), field, answered)).toEqual([]);
    expect(await wrong(ops.filter(platform), platformAdmin, answered)).toEqual([]);
  });

  it('somebody of the web without any permission of these screens: 403, or an answer that holds nothing', async () => {
    const C = await seedTestTenant(h, 'DOORC');
    await h.owner.role.updateMany({
      where: { tenantId: C.tenantId, key: 'MANAGER' },
      data: { permissionKeys: ['portal.manager.access'] },
    });
    const nobody = (await webLogin(h, C.code, '9876543211', DEMO_PASSWORD)).headers;
    const shut = ops.filter((o) => web(o) && !ANYBODY.includes(nameOf(o)));
    expect(await wrong(shut, nobody, (r) => r.status === 403)).toEqual([]);

    // the open ones, asked properly: no name of anybody or anything of the organization
    const names = [
      ...(await h.owner.user.findMany({ where: { tenantId: C.tenantId, id: { not: C.managerId } } })).map(
        (u) => u.name,
      ),
      ...(await h.owner.customer.findMany({ where: { tenantId: C.tenantId } })).map((c) => c.name),
      ...(await h.owner.hierarchyNode.findMany({ where: { tenantId: C.tenantId } })).map((n) => n.name),
    ];
    expect(names.length).toBeGreaterThan(5);
    const day = C.today;
    const node = C.nodeIds.ORG_REPORTING!.team!;
    const codes = ['completed_visits', 'attendance_pct'];
    const period = { from: day, to: day };
    const subject = { kind: 'NODE', id: node };
    const asks: [string, string, object?][] = [
      ['get', '/kpis'],
      ['get', '/dashboards'],
      ['post', '/kpis/values', { codes, period }],
      ['post', '/kpis/values', { codes, period, subject }],
      ['post', '/kpis/breakdown', { codes, period, by: 'PEOPLE', subject }],
      ['post', '/kpis/breakdown', { codes, period, by: 'CHILD_NODES', subject }],
      ...['NODE', 'EMPLOYEE', 'CUSTOMER', 'TERRITORY_NODE'].map(
        (kind) => ['get', `/insights/filter-options?for=CALENDAR&kind=${kind}`] as [string, string],
      ),
      ['get', `/insights/calendar?from=${day}&to=${day}&nodeId=${node}`],
      ['get', `/insights/calendar?from=${day}&to=${day}&userId=${C.userId}`],
      ...['planned_visits', 'pending_visits', 'leave'].map(
        (layer) => ['get', `/insights/calendar/day?date=${day}&nodeId=${node}&layer=${layer}`] as [string, string],
      ),
      ['get', '/insights/map'],
      ['get', `/insights/map?userId=${C.userId}`],
    ];
    const asked = async (who: Record<string, string>) => {
      const named: string[] = [];
      const refused: string[] = [];
      for (const [method, path, body] of asks) {
        const r = await h
          .http()
          [method as 'get'](`/api/v1${path}`)
          .set({ ...who, 'Idempotency-Key': randomUUID() })
          .send(body);
        const text = JSON.stringify(r.body);
        const seen = names.filter((n) => text.includes(JSON.stringify(n)));
        if (seen.length) named.push(`${path} names ${seen.join(', ')}`);
        // the question itself is right, so the answer is about the rights
        if (![200, 403, 404].includes(r.status)) refused.push(`${path} → ${r.status} ${text.slice(0, 300)}`);
      }
      return { named, refused };
    };
    // the same questions do name people, customers and nodes to somebody who may see them
    const all = await asked((await webLogin(h, C.code, C.adminEmail, DEMO_PASSWORD)).headers);
    expect(all.refused).toEqual([]);
    expect(all.named.length).toBeGreaterThanOrEqual(6);
    expect(await asked(nobody)).toEqual({ named: [], refused: [] });
  });

  it('the module "reports" switched off: no report, file, view or KPI setting for the administrator', async () => {
    const M = await seedTestTenant(h, 'DOORM');
    const own = (await webLogin(h, M.code, M.adminEmail, DEMO_PASSWORD)).headers;
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: M.tenantId, featureKey: 'reports', enabled: false, reason: 'test' },
    });
    await h.owner.tenant.update({ where: { id: M.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    // the builder is a module of its own (report_builder), the list of KPI definitions also serves the targets
    const builder = /\/reports\/(datasets|query)/;
    const of = ops.filter(
      (o) =>
        web(o) &&
        /\/(reports|kpi-definitions)(\/|$)/.test(o.path) &&
        !builder.test(o.path) &&
        nameOf(o) !== 'GET /admin/kpi-definitions',
    );
    expect(of.length).toBeGreaterThanOrEqual(20);
    expect(await wrong(of, own, (r) => r.status === 403 && r.body.error?.code === 'MODULE_NOT_ENABLED')).toEqual([]);
  });

  it('a suspended organization: nothing, on the web and on the phone, with the tokens it still has', async () => {
    await h
      .http()
      .post(`/api/v1/platform/tenants/${A.tenantId}/status`)
      .set(platformAdmin)
      .send({ status: 'SUSPENDED', reason: 'test' })
      .expect(200);
    const shut = (r: Answer) => r.status === 401 || r.status === 403;
    expect(await wrong(ops.filter(web), admin, shut)).toEqual([]);
    expect(await wrong(ops.filter(phone), field, shut)).toEqual([]);
  });
});
