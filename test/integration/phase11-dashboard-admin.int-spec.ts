import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DASHBOARD_TEMPLATES, widgetRows } from '../../src/insights/dashboards/defaults.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Saved = {
  id: string;
  widget: string;
  labels: object | null;
  enabled: boolean;
  size: string;
  surface: string;
  config: Record<string, unknown>;
  extraPermissions: string[];
};
type Template = {
  key: string;
  labels: Record<string, string>;
  version: number;
  active: boolean;
  changed: boolean;
  widgets: Saved[];
  catalogue: {
    widget: string;
    requires: string[];
    module: string | null;
    available?: false;
    fields: { key: string; options?: string[] }[];
  }[];
  maxWidgets: number;
};
type Refusal = { error: { code: string; details?: unknown } };
const MIGRATION = 'prisma/migrations/20270220200000_phase11_dashboards/migration.sql';
const reason = 'test';

type TestTenant = Awaited<ReturnType<typeof seedTestTenant>>;

/** Dashboards as data of the organization (PHASE11_CONTRACT §3.4). */
describeDb('Phase 11 B5 — settings of the dashboards', () => {
  let h: Harness;
  let A: TestTenant;
  let B: TestTenant;
  let admin: WebSession;
  let other: WebSession;

  const url = (key: string, tail = '') => `/api/v1/admin/dashboards/${key}${tail}`;
  const get = async (key: string, s = admin): Promise<Template> => {
    const r = await h.http().get(url(key)).set(s.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Template;
  };
  const patch = (key: string, body: object, s = admin) => h.http().patch(url(key)).set(s.headers).send(body);
  const saved = async (key: string, body: object): Promise<Template> => {
    const r = await patch(key, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Template;
  };
  const issues = async (key: string, body: object) => {
    const r = await patch(key, { reason, ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    const { details } = (r.body as { error: { details: { path: string; code: string }[] } }).error;
    return details.map((d) => `${d.path} ${d.code}`);
  };
  const configVersion = async (t = A) =>
    (await h.owner.tenant.findUniqueOrThrow({ where: { id: t.tenantId }, select: { configVersion: true } }))
      .configVersion;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'DSA');
    B = await seedTestTenant(h, 'DSB');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    other = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
  });
  afterAll(() => h?.close());

  it('the list and one dashboard with everything that can be added', async () => {
    const r = await h.http().get('/api/v1/admin/dashboards').set(admin.headers);
    expect((r.body.data as Template[]).map((t) => [t.key, t.changed])).toEqual(
      DASHBOARD_TEMPLATES.map((t) => [t.key, false]),
    );
    const t = await get('MANAGER');
    expect([t.version, t.changed, t.maxWidgets]).toEqual([1, false, 20]);
    const of = (widget: string) => t.catalogue.find((c) => c.widget === widget);
    expect(of('live_map')).toMatchObject({ requires: ['gps.live.view'], module: 'gps_tracking' });
    expect(of('live_map')!.available).toBeUndefined();
    // every card can be shown, and the cards of targets offer the organization's types
    expect(t.catalogue.filter((c) => c.available === false)).toEqual([]);
    const list = await h.owner.masterValue.findMany({
      where: { tenantId: A.tenantId, list: { key: 'target_type' }, active: true, deletedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    });
    for (const [widget, key] of [
      ['target_achievement', 'types'],
      ['target_trend', 'type'],
    ] as const)
      expect(of(widget)!.fields.find((f) => f.key === key)!.options).toEqual(list.map((x) => x.code));
  });

  it('a change keeps the ids, adds and removes cards, is audited and moves the version of the configuration', async () => {
    const t = await get('MANAGER');
    const [first, second, ...rest] = t.widgets;
    const before = [await configVersion(), await configVersion(B)];
    const body = {
      version: t.version,
      reason: 'Tasks first',
      labels: { en: 'My people' },
      widgets: [
        { widget: 'tasks_open', size: 'S', extraPermissions: ['task.record.view'] },
        second,
        { ...first, enabled: false },
        ...rest.slice(1),
      ],
    };
    const after = await saved('MANAGER', body);
    expect([after.version, after.changed, after.labels]).toEqual([2, true, { en: 'My people' }]);
    expect(after.widgets.slice(1).map((w) => w.id)).toEqual([second!.id, first!.id, ...rest.slice(1).map((w) => w.id)]);
    expect(after.widgets[0]).toMatchObject({
      widget: 'tasks_open',
      enabled: true,
      extraPermissions: ['task.record.view'],
    });
    expect(after.widgets[2]!.enabled).toBe(false);
    expect(await get('MANAGER')).toEqual(after);

    expect([await configVersion(), await configVersion(B)]).toEqual([before[0]! + 1, before[1]]);
    const [audit] = await h.owner.auditLog.findMany({
      where: { tenantId: A.tenantId, action: 'dashboard.template_updated' },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    expect(audit).toMatchObject({ reason: 'Tasks first', metadata: { key: 'MANAGER', version: 2 } });
    expect((audit!.before as { widgets: unknown[] }).widgets).toHaveLength(t.widgets.length);
    expect((audit!.after as { labels: object }).labels).toEqual({ en: 'My people' });
    // the other organization keeps its own
    expect((await get('MANAGER', other)).changed).toBe(false);

    const late = await patch('MANAGER', body);
    expect([late.status, (late.body as Refusal).error]).toMatchObject([
      409,
      { code: 'CONFLICT', details: { reason: 'VERSION_CONFLICT', currentVersion: 2 } },
    ]);
  });

  it('two changes at the same time: one is refused', async () => {
    const { version } = await get('REGIONAL');
    const both = await Promise.all(['One', 'Two'].map((en) => patch('REGIONAL', { version, reason, labels: { en } })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('back to the default: same cards, and a card that stayed keeps its id', async () => {
    const t = await get('MANAGER');
    const r = await h.http().post(url('MANAGER', '/reset')).set(admin.headers).send({ version: t.version, reason });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const after = r.body.data as Template;
    expect([after.version, after.changed]).toEqual([3, false]);
    expect(after.widgets.map((w) => w.widget)).toEqual(
      DASHBOARD_TEMPLATES.find((x) => x.key === 'MANAGER')!.widgets.map((w) => w.widget),
    );
    const idOf = (x: Template, widget: string) => x.widgets.find((w) => w.widget === widget)!.id;
    expect(idOf(after, 'kpi_row')).toBe(idOf(t, 'kpi_row'));
  });

  it('says what is wrong with a card', async () => {
    const { version, widgets } = await get('MANAGER');
    const [first] = widgets;
    const [strange] = (await get('MANAGER', other)).widgets;
    const card = (x: object) => ({ version, widgets: [x] });
    const row = (config: object) => card({ widget: 'kpi_row', config });
    expect(await issues('MANAGER', card(strange!))).toEqual(['widgets.0.id NOT_IN_LIST']);
    expect(await issues('MANAGER', card({ ...first, widget: 'tasks_open', config: {} }))).toEqual([
      'widgets.0.widget NOT_ALLOWED',
    ]);
    expect(await issues('MANAGER', { version, widgets: [first, first] })).toEqual(['widgets.1.id DUPLICATE']);
    expect(await issues('MANAGER', row({ codes: ['planned_visits', 'nothing'] }))).toEqual([
      'widgets.0.config.codes.1 UNKNOWN_KPI',
    ]);
    expect(await issues('MANAGER', row({ codes: ['gap'], targetType: 'NOTHING' }))).toEqual([
      'widgets.0.config.targetType NOT_IN_LIST',
    ]);
    expect(await issues('MANAGER', row({ colour: 'red' }))).toHaveLength(1);
    expect(await issues('MANAGER', card({ widget: 'tasks_open', extraPermissions: ['no.such.key'] }))).toEqual([
      'widgets.0.extraPermissions.0 NOT_IN_LIST',
    ]);
    expect(await issues('MANAGER', card({ widget: 'nothing' }))).toHaveLength(1);
    const many = Array.from({ length: 21 }, () => ({ widget: 'tasks_open' }));
    expect(await issues('MANAGER', { version, widgets: many })).toHaveLength(1);
    // who gets a dashboard is not changeable, and the keys of the catalogue are never taken from a request
    expect(await issues('MANAGER', { version, match: {} })).toHaveLength(1);
    expect(await issues('MANAGER', card({ widget: 'tasks_open', requires: [] }))).toHaveLength(1);
    expect(await issues('MANAGER', { version, widgets: [], reason: '' })).toHaveLength(1);
    expect((await get('MANAGER')).version).toBe(version);
  });

  it('without a type of target no card gets a figure about targets, and a card that has one can still be saved', async () => {
    const add = [
      ['my_kpis', { codes: ['planned_visits', 'gap'] }, 'codes.1'],
      ['ranking', { code: 'target_achievement_pct' }, 'code'],
      ['node_comparison', { codes: ['target_achievement_pct'] }, 'codes.0'],
      ['kpi_row', { codes: ['gap'] }, 'codes.0'],
    ] as const;
    // with a type every one of them is accepted
    const t = await get('BUSINESS_HEAD');
    const cards = add.map(([widget, config]) => ({ widget, config }));
    const stored = await saved('BUSINESS_HEAD', { version: t.version, reason, widgets: cards });
    const list = { tenantId: A.tenantId, list: { key: 'target_type' }, active: true };
    const ids = (await h.owner.masterValue.findMany({ where: list, select: { id: true } })).map((x) => x.id);
    expect(ids.length).toBeGreaterThan(0);
    await h.owner.masterValue.updateMany({ where: { id: { in: ids } }, data: { active: false } });
    try {
      const { version } = stored;
      for (const [widget, config, path] of add)
        expect(await issues('BUSINESS_HEAD', { version, widgets: [{ widget, config }] }), widget).toEqual([
          `widgets.0.config.${path} NOT_ALLOWED`,
        ]);
      const again = await saved('BUSINESS_HEAD', { version, reason, widgets: [...stored.widgets].reverse() });
      expect(again.widgets.map((w) => w.id)).toEqual(stored.widgets.map((w) => w.id).reverse());
    } finally {
      await h.owner.masterValue.updateMany({ where: { id: { in: ids } }, data: { active: true } });
    }
  });

  it('the dashboard for everybody cannot be switched off, another one can', async () => {
    const { version } = await get('EMPLOYEE');
    expect(await issues('EMPLOYEE', { version, active: false })).toEqual(['active NOT_ALLOWED']);
    const lead = await get('TEAM_LEADER');
    expect((await saved('TEAM_LEADER', { version: lead.version, active: false, reason })).active).toBe(false);
  });

  it('only with the key, and an unknown dashboard is 404', async () => {
    await h.owner.role.updateMany({
      where: { tenantId: B.tenantId, key: 'ORG_ADMIN' },
      data: { permissionKeys: ['portal.org.access', 'dashboard.org.view'] },
    });
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { authzVersion: { increment: 1 } } });
    const r = await h.http().get('/api/v1/admin/dashboards').set(other.headers);
    expect([r.status, (r.body as Refusal).error.code]).toEqual([403, 'FORBIDDEN']);
    expect((await patch('MANAGER', { version: 1, reason, active: false }, other)).status).toBe(403);
    expect((await h.http().get(url('NOTHING')).set(admin.headers)).status).toBe(404);
  });

  it('the migration gives an existing organization the same defaults, also when it runs again', async () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    const block = sql.slice(sql.indexOf('DO $$'), sql.indexOf('END $$;') + 'END $$;'.length);
    expect(block.length).toBeGreaterThan(5_000);
    const { tenantId } = await seedTestTenant(h, 'DSC');
    const rows = async () =>
      (
        await h.owner.dashboardTemplate.findMany({
          where: { tenantId },
          include: { widgets: { orderBy: { sortOrder: 'asc' } } },
          orderBy: { priority: 'asc' },
        })
      ).map(({ key, labels, surface, match, priority, active, version, widgets }) => ({
        ...{ key, labels, surface, match, priority, active, version },
        widgets: widgets.map(
          ({ widgetKey, labels: l, config, enabled, sortOrder, size, surface: s, extraPermissions }) => ({
            ...{ widgetKey, labels: l, config, enabled, sortOrder, size, surface: s, extraPermissions },
          }),
        ),
      }));
    const seeded = await rows();
    expect(seeded.map((t) => t.widgets)).toEqual(DASHBOARD_TEMPLATES.map((t) => widgetRows(t)));
    await h.owner.dashboardTemplate.deleteMany({ where: { tenantId } });
    await h.owner.$executeRawUnsafe(block);
    expect(await rows()).toEqual(seeded);
    // an organization that changed its dashboard keeps it
    await h.owner.dashboardTemplate.updateMany({
      where: { tenantId, key: 'MANAGER' },
      data: { labels: { en: 'Mine' } },
    });
    const count = () => h.owner.dashboardWidget.count();
    const before = await count();
    await h.owner.$executeRawUnsafe(block);
    expect(await count()).toBe(before);
    expect((await rows()).find((t) => t.key === 'MANAGER')!.labels).toEqual({ en: 'Mine' });
  });

  it('a card belongs to the organization of its dashboard: the database refuses the mix', async () => {
    const t = await h.owner.dashboardTemplate.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'MANAGER' } });
    const data = { id: randomUUID(), tenantId: B.tenantId, templateId: t.id, widgetKey: 'tasks_open', sortOrder: 1 };
    await expect(h.owner.dashboardWidget.create({ data })).rejects.toThrow();
  });
});
