import { randomUUID } from 'node:crypto';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Review of P11-B197 (a24b, aa09): somebody else's shared view with parts the editor may not see is not saved back
 * (WITHHELD_PARTS); the chart of an answer names the column of each series; run, detail and copy leave out the same
 * closed parts (column, group, aggregate, sort) and name each once; nothing left to show is refused alike.
 */
const PERIOD = { from: '2026-12-01', to: '2026-12-31' };
const base = 6_300_000_000 + (Date.now() % 800_000_000);
const mobile = (n: number) => String(base + n);
const LAT = 'Check-in latitude';

type Cell = string | null | { value?: string | null } | Record<string, unknown>;
type Answer = {
  columns: { key: string; label: string }[];
  rows: { cells: Record<string, Cell>; level?: number }[];
  hiddenFields: string[];
  chart: { series?: { key: string; label: string }[]; points: { x: Cell; y: (string | null)[] }[] } | null;
};

describeDb('P11-B197 review — saving shared views back, chart series, closed parts alike', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    h = await createHarness();
    A = await rptFix(h, 'VWR');
    const o = h.owner;
    const { tenantId } = A;
    const roles = await o.role.findMany({ where: { tenantId } });
    const all = [...roles].sort((x, y) => y.permissionKeys.length - x.permissionKeys.length)[0]!.permissionKeys;
    const noGps = [
      ...new Set([
        ...all,
        'portal.org.access',
        'report.builder.use',
        'report.standard.view',
        'report.view.share',
        'visit.record.view',
        'customer.record.view',
      ]),
    ].filter((k) => !k.startsWith('gps.'));
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // report.view.share with ORG scope: may change shared views of others (canEdit)
      nogps: { name: 'VR nogps', mobile: mobile(1), places: [], grants: [{ scope: 'ORG', keys: noGps }] },
      gps: {
        name: 'VR gps',
        mobile: mobile(2),
        places: [],
        grants: [{ scope: 'ORG', keys: [...noGps, 'gps.timeline.view', 'gps.live.view'] }],
      },
      // loses the GPS keys after saving a view of their own (P11-B207, 4)
      lost: {
        name: 'VR lost',
        mobile: mobile(3),
        places: [],
        grants: [{ scope: 'ORG', keys: [...noGps, 'gps.timeline.view', 'gps.live.view'] }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) {
      ids[k] = await addFixViewer(h, A.f, v);
      s[k] = await webLogin(h, A.f.T.code, v.mobile, DEMO_PASSWORD);
    }
    // custom fields of visits: a closed group (Tier) and a closed total (Salary) for whoever lacks gps.timeline.view
    const last = await o.customFieldSchema.findFirst({
      where: { tenantId, target: 'visit' },
      orderBy: { version: 'desc' },
    });
    await o.customFieldSchema.create({
      data: {
        tenantId,
        target: 'visit',
        version: (last?.version ?? 0) + 1,
        reason: 'review',
        schema: {
          version: 1,
          fields: [
            { key: 'tier', type: 'text', labels: { en: 'Tier' }, sensitive: true, permission: 'gps.timeline.view' },
            {
              key: 'salary',
              type: 'number',
              labels: { en: 'Salary' },
              sensitive: true,
              permission: 'gps.timeline.view',
            },
            { key: 'visits_n', type: 'number', labels: { en: 'Visits' } },
            { key: 'orders', type: 'number', labels: { en: 'Orders' } },
          ],
        },
      },
    });
    const done = await o.visit.findFirstOrThrow({ where: { tenantId, completedAt: { not: null }, userId: A.p.P1! } });
    await o.visit.update({
      where: { id: done.id },
      data: { customData: { tier: 'Gold', salary: 5000, visits_n: 10, orders: 99 } },
    });
  }, 400_000);
  afterAll(async () => h?.close());

  const get = (who: string, p: string) => h.http().get(`/api/v1${p}`).set(s[who]!.headers);
  const post = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const patch = (who: string, p: string, body: object) => h.http().patch(`/api/v1${p}`).set(s[who]!.headers).send(body);
  const mk = async (query: object, who = 'gps') => {
    const r = await post(who, '/reports/views', {
      view: { source: 'BUILDER', name: `R ${randomUUID()}`, query: { dataset: 'visit', period: PERIOD, ...query } },
      share: { visibility: 'SHARED', roleIds: [] },
    });
    expect(r.status, JSON.stringify(r.body.error)).toBe(201);
    return r.body.data.id as string;
  };
  const run = async (who: string, id: string, status = 200) => {
    const r = await post(who, `/reports/views/${id}/run`, { pageSize: 100 });
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body as { data: { builder: Answer }; error?: { code: string; details: Record<string, unknown> } };
  };
  const value = (c: Cell | undefined) =>
    c && typeof c === 'object' && 'value' in c ? (c.value as string | null) : ((c as string | null) ?? null);
  const nameOf = (c: Cell | undefined) =>
    c && typeof c === 'object' && 'name' in c ? String(c.name) : typeof c === 'string' ? c : null;

  it('M1: a shared view with parts I may not see is not saved back by me (WITHHELD_PARTS); name and sharing may change', async () => {
    const cases: Record<string, object> = {
      closedColumn: { columns: [{ field: 'employee' }, { field: 'check_in_lat', label: 'My place' }] },
      closedAggregate: {
        groupBy: [{ field: 'employee' }],
        aggregates: [{ fn: 'MAX', field: 'check_in_lat', label: 'North most' }, { fn: 'COUNT' }],
        sort: [{ by: 'aggregate:1', dir: 'DESC' }],
        chart: { kind: 'BAR', x: 'employee', y: ['aggregate:0', 'aggregate:1'] },
      },
      sortOnClosedNotShown: { columns: [{ field: 'employee' }], sort: [{ by: 'check_in_lat', dir: 'DESC' }] },
    };
    for (const [k, q] of Object.entries(cases)) {
      const id = await mk(q);
      const before = (await h.owner.savedReportView.findUniqueOrThrow({ where: { id } })).query;
      const d = (await get('nogps', `/reports/views/${id}`)).body.data;
      expect([k, d.canEdit, d.withheld]).toEqual([k, true, true]);
      const save = await patch('nogps', `/reports/views/${id}`, { version: d.version, query: d.query });
      expect([k, save.status, save.body.error?.details?.reason]).toEqual([k, 403, 'WITHHELD_PARTS']);
      expect(save.body.error.details.withheld).toEqual([LAT]);
      // the owner's view is as it was
      expect((await h.owner.savedReportView.findUniqueOrThrow({ where: { id } })).query).toEqual(before);
      const renamed = await patch('nogps', `/reports/views/${id}`, { version: d.version, name: `Renamed ${k}` });
      expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
      expect((await h.owner.savedReportView.findUniqueOrThrow({ where: { id } })).query).toEqual(before);
    }
    // nothing withheld: the query may be changed by a holder of report.view.share with ORG scope, as before
    const open = await mk({ columns: [{ field: 'employee' }] });
    const d = (await get('nogps', `/reports/views/${open}`)).body.data;
    expect(d.withheld).toBe(false);
    const ok = await patch('nogps', `/reports/views/${open}`, {
      version: d.version,
      query: { ...d.query, columns: [{ field: 'employee' }, { field: 'customer' }] },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('the chart names the column of each series in this answer; a series on a closed total is absent, never moved', async () => {
    const q = {
      groupBy: [{ field: 'employee' }],
      aggregates: [
        { fn: 'SUM', field: 'custom.salary', label: 'Salary' },
        { fn: 'SUM', field: 'custom.visits_n', label: 'Visits' },
        { fn: 'SUM', field: 'custom.orders', label: 'Orders' },
      ],
      chart: { kind: 'BAR', x: 'employee', y: ['aggregate:0', 'aggregate:1', 'aggregate:2'] },
    };
    const id = await mk(q);
    const check = (a: Answer, keys: string[], labels: string[]) => {
      expect(a.chart!.series).toEqual(keys.map((key, i) => ({ key, label: labels[i] })));
      for (const key of keys) expect(a.columns.map((c) => c.key)).toContain(key);
      // the y of a point are the values of the columns named by the series, in the row of that group
      const p1 = a.chart!.points.find((p) => nameOf(p.x) === 'P1')!;
      const row = a.rows.find((r) => r.level === 1 && nameOf(r.cells.employee) === 'P1')!;
      expect(p1.y).toEqual(keys.map((k) => value(row.cells[k])));
      return p1.y;
    };
    const full = (await run('gps', id)).data.builder;
    expect(
      check(full, ['aggregate:0', 'aggregate:1', 'aggregate:2'], ['Salary', 'Visits', 'Orders']).map(Number),
    ).toEqual([5000, 10, 99]);
    // another person without the right: Salary is gone, Visits and Orders keep their own keys and values
    const other = (await run('nogps', id)).data.builder;
    expect(other.hiddenFields).toEqual(['a field']);
    expect(check(other, ['aggregate:1', 'aggregate:2'], ['Visits', 'Orders']).map(Number)).toEqual([10, 99]);
    // the owner who lost the right: the same
    const own = await h.owner.savedReportView.create({
      data: {
        tenantId: A.tenantId,
        ownerUserId: ids.nogps!,
        name: 'Own chart',
        source: 'BUILDER',
        visibility: 'PRIVATE',
        query: { dataset: 'visit', period: PERIOD, ...q } as never,
      },
    });
    const mine = (await run('nogps', own.id)).data.builder;
    expect(check(mine, ['aggregate:1', 'aggregate:2'], ['Visits', 'Orders']).map(Number)).toEqual([10, 99]);
    // the only series on a closed total: no chart
    const only = await mk({ ...q, chart: { kind: 'BAR', x: 'employee', y: ['aggregate:0'] } });
    expect((await run('nogps', only)).data.builder.chart).toBeNull();
    // an own query names its series too
    const plain = await post('nogps', '/reports/query', {
      query: {
        dataset: 'visit',
        period: PERIOD,
        groupBy: [{ field: 'employee' }],
        aggregates: [{ fn: 'COUNT' }, { fn: 'SUM', field: 'custom.orders', label: 'Orders' }],
        chart: { kind: 'BAR', x: 'employee', y: ['aggregate:1'] },
      },
    });
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    expect(plain.body.data.chart.series).toEqual([{ key: 'aggregate:1', label: 'Orders' }]);
  });

  it('run, detail and copy leave out the same closed parts and name each once; nothing left is refused alike', async () => {
    const parts = async (id: string) => {
      const r = await run('nogps', id);
      const d = (await get('nogps', `/reports/views/${id}`)).body.data;
      const c = await post('nogps', `/reports/views/${id}/copy`, {});
      return { run: r.data.builder, detail: d, copy: c };
    };
    // a sort on a closed field that is no column: left out and named everywhere (before: run 403, detail silent)
    const sort = await parts(
      await mk({ columns: [{ field: 'employee' }], sort: [{ by: 'check_in_lat', dir: 'DESC' }] }),
    );
    expect(sort.run.hiddenFields).toEqual([LAT]);
    expect([sort.detail.withheld, sort.detail.query.sort]).toEqual([true, []]);
    expect([sort.copy.status, sort.copy.body.data.dropped]).toEqual([201, [LAT]]);
    expect((await get('nogps', `/reports/views/${sort.copy.body.data.view.id}`)).body.data.query.sort).toEqual([]);

    // a closed group: left out in the run as in the detail and the copy (before: run 403)
    const group = await parts(
      await mk({ groupBy: [{ field: 'employee' }, { field: 'custom.tier' }], aggregates: [{ fn: 'COUNT' }] }),
    );
    expect(group.run.hiddenFields).toEqual(['a field']);
    expect(group.run.columns.map((c) => c.key)).toEqual(['employee', 'aggregate:0']);
    expect(group.detail.query.groupBy).toEqual([{ field: 'employee' }]);
    expect([group.copy.status, group.copy.body.data.dropped]).toEqual([201, ['a field']]);

    // two totals of one closed field: named once
    const twice = await parts(
      await mk({
        groupBy: [{ field: 'employee' }],
        aggregates: [{ fn: 'COUNT' }, { fn: 'MAX', field: 'check_in_lat' }, { fn: 'MIN', field: 'check_in_lat' }],
      }),
    );
    expect(twice.run.hiddenFields).toEqual([LAT]);
    expect(twice.copy.body.data.dropped).toEqual([LAT]);

    // nothing left to show: the run and the copy give the same reason (before: the copy saved a view of groups only)
    for (const q of [
      { columns: [{ field: 'check_in_lat' }] },
      { groupBy: [{ field: 'employee' }], aggregates: [{ fn: 'MAX', field: 'check_in_lat' }] },
    ]) {
      const id = await mk(q);
      const r = await run('nogps', id, 403);
      expect(r.error!.details).toMatchObject({ reason: 'FIELD_NOT_ALLOWED', label: LAT });
      const c = await post('nogps', `/reports/views/${id}/copy`, {});
      expect([c.status, c.body.error?.details?.reason, c.body.error?.details?.label]).toEqual([
        403,
        'FIELD_NOT_ALLOWED',
        LAT,
      ]);
    }
  });
  it('G1: a filter without a value on a closed field and a closed column or sort of a standard view are withheld', async () => {
    // (a) "is not empty" on a closed field: hidden and named; not saved back by me; a copy goes without it
    const f = await mk({ columns: [{ field: 'employee' }], filters: [{ field: 'check_in_lat', op: 'isNotEmpty' }] });
    const d = (await get('nogps', `/reports/views/${f}`)).body.data;
    expect([d.withheld, d.query.filters]).toEqual([
      true,
      [{ field: 'check_in_lat', op: 'isNotEmpty', value: { hidden: true } }],
    ]);
    const back = await patch('nogps', `/reports/views/${f}`, { version: d.version, query: d.query });
    expect([back.status, back.body.error?.details?.reason, back.body.error?.details?.withheld]).toEqual([
      403,
      'WITHHELD_PARTS',
      [LAT],
    ]);
    const fc = await post('nogps', `/reports/views/${f}/copy`, {});
    expect([fc.status, fc.body.data.dropped]).toEqual([201, [LAT]]);
    expect((await get('nogps', `/reports/views/${fc.body.data.view.id}`)).body.data.query.filters).toEqual([]);
    // the owner reads it as saved
    expect((await get('gps', `/reports/views/${f}`)).body.data.query.filters).toEqual([
      { field: 'check_in_lat', op: 'isNotEmpty' },
    ]);

    // (b) a standard view with the Distance of RPT-05 (GPS): a column left out and named, but no restriction
    const std = async (query: object) => {
      const r = await post('gps', '/reports/views', {
        view: { source: 'STANDARD', name: `S ${randomUUID()}`, report: 'RPT-05', query },
        share: { visibility: 'SHARED', roleIds: [] },
      });
      expect(r.status, JSON.stringify(r.body.error)).toBe(201);
      return r.body.data.id as string;
    };
    const cols = ['day', 'person', 'done', 'distance'];
    const col = await std({ columns: cols, filters: { period: PERIOD } });
    const cd = (await get('nogps', `/reports/views/${col}`)).body.data;
    expect([cd.withheld, cd.query.columns]).toEqual([true, ['day', 'person', 'done']]);
    const cb = await patch('nogps', `/reports/views/${col}`, { version: cd.version, query: cd.query });
    expect([cb.status, cb.body.error?.details?.reason, cb.body.error?.details?.withheld]).toEqual([
      403,
      'WITHHELD_PARTS',
      ['Distance'],
    ]);
    expect((await h.owner.savedReportView.findUniqueOrThrow({ where: { id: col } })).query).toMatchObject({
      columns: cols,
    });
    // the run is not restricted: its rows stay, the column is left out
    const r = await post('nogps', `/reports/views/${col}/run`, {});
    expect([r.status, r.body.data?.restricted]).toEqual([200, false]);
    expect(r.body.data.report).not.toBeNull();
    const cc = await post('nogps', `/reports/views/${col}/copy`, {});
    expect([cc.status, cc.body.data.dropped]).toEqual([201, ['Distance']]);
    // the owner reads it as saved
    expect((await get('gps', `/reports/views/${col}`)).body.data).toMatchObject({
      withheld: false,
      query: { columns: cols },
    });

    // a sort on Distance: left out of the detail and the copy and named
    const sorted = await std({
      columns: ['day', 'person', 'done'],
      sort: { key: 'distance', dir: 'DESC' },
      filters: { period: PERIOD },
    });
    const sd = (await get('nogps', `/reports/views/${sorted}`)).body.data;
    expect([sd.withheld, sd.query.sort]).toEqual([true, undefined]);
    const sc = await post('nogps', `/reports/views/${sorted}/copy`, {});
    expect([sc.status, sc.body.data.dropped]).toEqual([201, ['Distance']]);
  });
  const std = async (query: object) => {
    const r = await post('gps', '/reports/views', {
      view: {
        source: 'STANDARD',
        name: `S ${randomUUID()}`,
        report: 'RPT-05',
        query: { filters: { period: PERIOD }, ...query },
      },
      share: { visibility: 'SHARED', roleIds: [] },
    });
    expect(r.status, JSON.stringify(r.body.error)).toBe(201);
    return r.body.data.id as string;
  };

  it('P11-B207 (1): a standard view with only closed columns is refused like a builder view, run and copy', async () => {
    const id = await std({ columns: ['distance', 'stops'] });
    const r = await post('nogps', `/reports/views/${id}/run`, {});
    expect([r.status, r.body.error?.details?.reason, r.body.error?.details?.label]).toEqual([
      403,
      'FIELD_NOT_ALLOWED',
      'Distance',
    ]);
    const c = await post('nogps', `/reports/views/${id}/copy`, {});
    expect([c.status, c.body.error?.details?.reason, c.body.error?.details?.label]).toEqual([
      403,
      'FIELD_NOT_ALLOWED',
      'Distance',
    ]);
    // the detail keeps its shape: withheld, the columns left out
    const d = (await get('nogps', `/reports/views/${id}`)).body.data;
    expect([d.withheld, d.query.columns]).toEqual([true, []]);
    // one open column left: the run answers with it
    const one = await std({ columns: ['distance', 'done'] });
    const ok = await post('nogps', `/reports/views/${one}/run`, {});
    expect([ok.status, ok.body.data?.restricted]).toEqual([200, false]);
    expect(ok.body.data.report.columns.map((x: { key: string }) => x.key)).toEqual(['done']);
  });

  it('P11-B207 (2): a closed sort of a standard view is left out of the run too and named', async () => {
    const id = await std({ columns: ['day', 'person', 'done'], sort: { key: 'distance', dir: 'DESC' } });
    const r = await post('nogps', `/reports/views/${id}/run`, {});
    expect([r.status, r.body.data?.restricted], JSON.stringify(r.body.error)).toEqual([200, false]);
    expect(r.body.data.report.hiddenFields).toEqual(['Distance']);
    const d = (await get('nogps', `/reports/views/${id}`)).body.data;
    expect([d.withheld, d.query.sort]).toEqual([true, undefined]);
    // whoever may see it runs it as saved
    const g = await post('gps', `/reports/views/${id}/run`, {});
    // (an answer without hidden columns has no hiddenFields)
    expect([g.status, g.body.data.report.hiddenFields ?? []]).toEqual([200, []]);
  });

  it('P11-B207 (4): an own view whose owner lost a key, saved unchanged, says what is closed; it stays whole', async () => {
    const r = await post('lost', '/reports/views', {
      view: {
        source: 'BUILDER',
        name: `L ${randomUUID()}`,
        query: {
          dataset: 'visit',
          period: PERIOD,
          columns: [{ field: 'employee' }],
          filters: [{ field: 'check_in_lat', op: 'gte', value: 10 }],
        },
      },
      share: { visibility: 'PRIVATE', roleIds: [] },
    });
    expect(r.status, JSON.stringify(r.body.error)).toBe(201);
    const id = r.body.data.id as string;
    const before = (await h.owner.savedReportView.findUniqueOrThrow({ where: { id } })).query;
    const { tenantId } = A;
    for (const ur of await h.owner.userRole.findMany({ where: { userId: ids.lost } })) {
      const role = await h.owner.role.findUniqueOrThrow({ where: { id: ur.roleId } });
      await h.owner.role.update({
        where: { id: role.id },
        data: { permissionKeys: role.permissionKeys.filter((k) => !k.startsWith('gps.')) },
      });
    }
    await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
    const d = (await get('lost', `/reports/views/${id}`)).body.data;
    expect(d.query.filters).toEqual([{ field: 'check_in_lat', op: 'gte', value: { hidden: true } }]);
    const save = await patch('lost', `/reports/views/${id}`, { version: d.version, query: d.query });
    expect([save.status, save.body.error?.details?.reason, save.body.error?.details?.withheld]).toEqual([
      403,
      'WITHHELD_PARTS',
      [LAT],
    ]);
    expect((await h.owner.savedReportView.findUniqueOrThrow({ where: { id } })).query).toEqual(before);
    // the owner may still change it without the closed part, and rename it
    const renamed = await patch('lost', `/reports/views/${id}`, { version: d.version, name: 'Renamed own' });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    const without = await patch('lost', `/reports/views/${id}`, {
      version: renamed.body.data.version,
      query: { ...d.query, filters: [] },
    });
    expect(without.status, JSON.stringify(without.body)).toBe(200);
  });
});
