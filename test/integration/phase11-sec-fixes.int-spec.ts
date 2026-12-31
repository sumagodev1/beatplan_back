import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import { newAsset, req, setupAsset } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

/**
 * Security review of a6fe370..be0da37 (P11-B192): places in custom fields of a person's records (M1), id filters of
 * shared standard views (M2), NUL characters (S1), closed parts of shared views (S2), the place in the evidence of a
 * step of the records engine (S3). Taken over from the reviewer's rs-attack / rs-records as assertions.
 */
const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const base = 6_100_000_000 + (Date.now() % 800_000_000);
const mobile = (n: number) => String(base + n);
/** the coordinates written below: none of them may come out where the caller may not see them */
const CANARY = /19\.0760|72\.8777|19\.0771|72\.8788/;

describeDb('P11-B192 security fixes (builder, views, NUL, workflow evidence)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  let farShop: string;
  let farBeat: string;

  beforeAll(async () => {
    h = await createHarness({ EXPORT_WORKERS: '0', EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'secfix-')) });
    A = await rptFix(h, 'SFX');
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
        'report.export.run',
        'customer.record.export',
        'visit.record.view',
        'customer.record.view',
        'task.record.view',
        'exp.claim.view',
        'beat.record.view',
      ]),
    ].filter((k) => !k.startsWith('gps.'));
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      nogps: { name: 'SF nogps', mobile: mobile(1), places: [], grants: [{ scope: 'ORG', keys: noGps }] },
      small: {
        name: 'SF small',
        mobile: mobile(3),
        places: [['ORG_REPORTING', A.n.RX1!]],
        grants: [
          {
            scope: sub,
            keys: [
              'portal.org.access',
              'report.standard.view',
              'customer.record.view',
              'plan.record.view',
              'report.export.run',
              'customer.record.export',
              'visit.record.view',
              'report.builder.use',
            ],
          },
        ],
      },
      gps: {
        name: 'SF gps',
        mobile: mobile(5),
        places: [],
        grants: [{ scope: 'ORG', keys: [...noGps, 'gps.timeline.view', 'gps.live.view'] }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) {
      await addFixViewer(h, A.f, v);
      s[k] = await webLogin(h, A.f.T.code, v.mobile, DEMO_PASSWORD);
    }

    farShop = (
      await o.customer.create({
        data: {
          id: randomUUID(),
          tenantId,
          code: 'SF-FAR',
          name: 'Far shop',
          assignedUserId: A.p.P3!,
          lat: 10.1,
          lng: 70.5,
        },
      })
    ).id;
    farBeat = (await o.beat.create({ data: { tenantId, code: 'SF-BEAT', name: 'Far beat' } })).id;

    // M1: a visit, a task and a claim whose custom fields hold places under names of their own
    const geo = { lat: 19.0760123, lng: 72.8777456 };
    const done = await o.visit.findFirstOrThrow({ where: { tenantId, completedAt: { not: null }, userId: A.p.P1! } });
    await o.visit.update({
      where: { id: done.id },
      data: { customData: { lat: geo.lat, latitude: '19.0760123', checkInLat: geo.lat, long: geo.lng, note: 'n' } },
    });
    const schema = (target: string) => ({
      version: 1,
      fields: [
        { key: 'lat', type: 'number', labels: { en: 'CF lat' } },
        { key: 'latitude', type: 'text', labels: { en: 'CF latitude' } },
        { key: 'checkInLat', type: 'number', labels: { en: 'CF cil' } },
        { key: 'long', type: 'number', labels: { en: 'CF long' } },
        { key: 'spot', type: 'geo', labels: { en: 'Spot' } },
        { key: 'note', type: 'text', labels: { en: `Note of ${target}` } },
      ],
    });
    for (const target of ['visit', 'task', 'claim']) {
      const last = await o.customFieldSchema.findFirst({ where: { tenantId, target }, orderBy: { version: 'desc' } });
      await o.customFieldSchema.create({
        data: { tenantId, target, version: (last?.version ?? 0) + 1, reason: 'sec-fix', schema: schema(target) },
      });
    }
    await o.expenseClaim.updateMany({
      where: { tenantId },
      data: { customData: { lat: geo.lat, checkInLat: geo.lat } },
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
  type Meta = { fields: { key: string; sensitivity: string }[] };
  const fieldsOf = async (who: string, ds: string) =>
    new Map(((await get(who, `/reports/datasets/${ds}`).expect(200)).body.data as Meta).fields.map((f) => [f.key, f]));
  const PLACES = [
    'custom.lat',
    'custom.latitude',
    'custom.checkInLat',
    'custom.long',
    'custom.spot.lat',
    'custom.spot.lng',
  ];

  it('M1: places under names of their own in custom fields of visits and claims are LOCATION; tasks offer none', async () => {
    const period = { period: { from: '2026-01-01', to: '2026-12-31' } };
    for (const ds of ['visit', 'expense_claim']) {
      // without gps.timeline.view: not offered, refused as column, filter, aggregate and values
      const closed = await fieldsOf('nogps', ds);
      for (const k of PLACES) expect(closed.has(k), `${ds} ${k}`).toBe(false);
      expect(closed.get('custom.note')?.sensitivity).toBe('NONE');
      for (const k of ['custom.lat', 'custom.latitude', 'custom.checkInLat', 'custom.long']) {
        const col = await post('nogps', '/reports/query', {
          query: { dataset: ds, ...period, columns: [{ field: k }] },
        });
        expect(col.status, `${ds} column ${k}`).toBe(403);
        expect(col.body.error.details.reason).toBe('FIELD_NOT_ALLOWED');
        const max = await post('nogps', '/reports/query', {
          query: { dataset: ds, ...period, aggregates: [{ fn: 'MAX', field: k }] },
        });
        expect(max.status, `${ds} MAX ${k}`).toBe(403);
        const filter = await post('nogps', '/reports/query', {
          query: {
            dataset: ds,
            ...period,
            columns: [{ field: 'custom.note' }],
            filters: [{ field: k, op: 'gt', value: 19 }],
          },
        });
        expect(filter.status, `${ds} filter ${k}`).toBe(403);
        const values = await get('nogps', `/reports/datasets/${ds}/values?field=${k}`);
        expect(values.status, `${ds} values ${k}`).toBeGreaterThanOrEqual(400);
        expect(values.status).toBeLessThan(500);
        for (const r of [col, max, filter, values]) expect(JSON.stringify(r.body)).not.toMatch(CANARY);
      }
      // with it: LOCATION, the row's person decides
      const open = await fieldsOf('gps', ds);
      for (const k of PLACES) expect(open.get(k)?.sensitivity, `${ds} ${k}`).toBe('LOCATION');
    }
    const r = await post('gps', '/reports/query', {
      query: { dataset: 'visit', ...period, columns: [{ field: 'custom.checkInLat' }, { field: 'custom.latitude' }] },
    });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body.data.rows)).toMatch(/19\.076012/);

    // tasks: their places belong to the creator, else the assignee; the builder doesn't offer them to anybody (GAPS)
    for (const who of ['nogps', 'gps']) {
      const t = await fieldsOf(who, 'task');
      for (const k of PLACES) expect(t.has(k), `task ${who} ${k}`).toBe(false);
      expect(t.has('custom.note')).toBe(true);
      const q = await post(who, '/reports/query', { query: { dataset: 'task', columns: [{ field: 'custom.lat' }] } });
      expect(q.status).toBe(400);
    }
  }, 120_000);

  it('M2: a shared standard view names a customer or beat outside my scope: withheld, never 404', async () => {
    const make = async (report: string, filters: object) => {
      const r = await post('nogps', '/reports/views', {
        view: { source: 'STANDARD', name: `V ${report} ${randomUUID().slice(0, 5)}`, report, query: { filters } },
        share: { visibility: 'SHARED', roleIds: [] },
      });
      expect(r.status, JSON.stringify(r.body.error)).toBe(201);
      return r.body.data.id as string;
    };
    for (const [report, f, secret] of [
      ['RPT-10', { customerId: farShop }, farShop],
      ['RPT-09', { customerId: farShop }, farShop],
      ['RPT-09', { beatId: farBeat }, farBeat],
      ['RPT-09', { userId: A.p.P3 }, A.p.P3!],
    ] as const) {
      const id = await make(report, { period: WEEK, ...f });
      const key = Object.keys(f)[0]!;
      const v = await get('small', `/reports/views/${id}`);
      expect(v.status, `${report} ${key} detail`).toBe(200);
      expect(v.body.data.query.filters[key]).toEqual({ restricted: true });
      expect(JSON.stringify(v.body)).not.toContain(secret);
      const run = await post('small', `/reports/views/${id}/run`, {});
      expect(run.status, `${report} ${key} run`).toBe(200);
      expect(run.body.data.restricted).toBe(true);
      expect(JSON.stringify(run.body)).not.toContain(secret);
      const copy = await post('small', `/reports/views/${id}/copy`, {});
      expect(copy.status, `${report} ${key} copy ${JSON.stringify(copy.body.error)}`).toBe(201);
      expect(copy.body.data.dropped).toContain(key);
      expect(JSON.stringify(copy.body)).not.toContain(secret);
      const file = await post('small', '/reports/exports', { source: { view: id }, format: 'CSV', locale: 'en' });
      expect(file.status, `${report} ${key} file`).not.toBe(404);
      expect(file.status).toBeLessThan(500);
    }
  }, 120_000);

  it('S1: a NUL character answers 400, never 500', async () => {
    const N = 'a\u0000b';
    const q = { dataset: 'visit', columns: [{ field: 'employee' }] };
    const ok = (
      await post('nogps', '/reports/views', { view: { source: 'BUILDER', name: `ok ${randomUUID()}`, query: q } })
    ).body.data.id as string;
    const calls: [string, () => Promise<{ status: number }>][] = [
      ['view name', () => post('nogps', '/reports/views', { view: { source: 'BUILDER', name: N, query: q } })],
      ['copy name', () => post('nogps', `/reports/views/${ok}/copy`, { name: N })],
      [
        'patch name',
        () =>
          h
            .http()
            .patch(`/api/v1/reports/views/${ok}`)
            .set({ ...s.nogps!.headers, 'Idempotency-Key': randomUUID() })
            .send({ version: 1, name: N }),
      ],
      [
        'standard report',
        () => post('nogps', '/reports/views', { view: { source: 'STANDARD', name: 'x2', report: N, query: {} } }),
      ],
      ['run q', () => post('nogps', '/reports/RPT-10/run', { q: N })],
      ['run groupKey', () => post('nogps', '/reports/RPT-13/run', { groupKey: N })],
      ['code in the path', () => post('nogps', '/reports/RPT%00/run', {})],
      ['definition', () => get('nogps', '/reports/RPT%00')],
      ['dataset', () => get('nogps', '/reports/datasets/a%00b')],
      ['options q', () => get('nogps', '/insights/filter-options?for=REPORT&key=RPT-10&kind=CUSTOMER&q=a%00b')],
      // older modules: the database refuses the character (22021 / 22P05), the exception filter answers 400 (F2)
      ['customer name', () => post('nogps', '/admin/customers', { name: `Shop ${N}`, reason: 'x' })],
      ['customer search', () => get('nogps', '/admin/customers?search=a%00b')],
    ];
    for (const [l, call] of calls) {
      const r = (await call()) as { status: number; body?: unknown };
      expect(r.status, `${l} ${JSON.stringify(r.body)}`).toBe(400);
      expect(JSON.stringify(r.body ?? {}), l).not.toContain('a\\u0000b');
    }
  }, 60_000);

  it('S2: a shared builder view with closed parts: no key or own label of them, chart and sort leave them out', async () => {
    const mk = async (query: object) => {
      const r = await post('gps', '/reports/views', {
        view: {
          source: 'BUILDER',
          name: `G ${randomUUID()}`,
          query: { dataset: 'visit', period: { from: '2026-12-01', to: '2026-12-31' }, ...query },
        },
        share: { visibility: 'SHARED', roleIds: [] },
      });
      expect(r.status, JSON.stringify(r.body.error)).toBe(201);
      return r.body.data.id as string;
    };
    const col = await mk({ columns: [{ field: 'employee' }, { field: 'check_in_lat', label: 'MY LABEL 19.0760' }] });
    const v = await get('nogps', `/reports/views/${col}`);
    expect(v.status).toBe(200);
    expect(JSON.stringify(v.body.data.query)).not.toMatch(/check_in_lat|MY LABEL/);
    expect(v.body.data.withheld).toBe(true);
    const c = await post('nogps', `/reports/views/${col}/copy`, {});
    expect(c.status, JSON.stringify(c.body.error)).toBe(201);
    expect(JSON.stringify(c.body)).not.toMatch(/MY LABEL/);
    const run = await post('nogps', `/reports/views/${col}/run`, {});
    expect(run.status).toBe(200);
    expect(run.body.data.builder.hiddenFields.length).toBe(1);

    const agg = {
      groupBy: [{ field: 'employee' }],
      aggregates: [{ fn: 'COUNT' }, { fn: 'MAX', field: 'check_in_lat' }],
    };
    const cases = {
      chart: { ...agg, chart: { kind: 'BAR', x: 'employee', y: ['aggregate:1'] } },
      chartBoth: { ...agg, chart: { kind: 'BAR', x: 'employee', y: ['aggregate:0', 'aggregate:1'] } },
      aggsort: { ...agg, sort: [{ by: 'aggregate:1', dir: 'DESC' }] },
      colsort: {
        columns: [{ field: 'employee' }, { field: 'check_in_lat' }],
        sort: [{ by: 'check_in_lat', dir: 'DESC' }],
      },
    };
    for (const [k, q] of Object.entries(cases)) {
      const id = await mk(q);
      const r = await post('nogps', `/reports/views/${id}/run`, {});
      expect(r.status, `${k} ${JSON.stringify(r.body.error)}`).toBe(200);
      expect(JSON.stringify(r.body)).not.toMatch(CANARY);
      if (k === 'chart') expect(r.body.data.builder.chart).toBeNull();
      if (k === 'chartBoth') expect(r.body.data.builder.chart.points.length).toBeGreaterThan(0);
      const d = await get('nogps', `/reports/views/${id}`);
      expect(JSON.stringify(d.body.data.query), k).not.toMatch(/check_in_lat|aggregate:1/);
      const copy = await post('nogps', `/reports/views/${id}/copy`, {});
      expect(copy.status, `${k} copy ${JSON.stringify(copy.body.error)}`).toBe(201);
      const f = await post('nogps', '/reports/exports', { source: { view: id }, format: 'CSV', locale: 'en' });
      expect(f.status, `${k} file ${JSON.stringify(f.body.error)}`).toBeLessThan(300);
      // the owner, who may see it, keeps it all
      const mine = await get('gps', `/reports/views/${id}`);
      expect(JSON.stringify(mine.body.data.query)).toMatch(/check_in_lat/);
    }
  }, 120_000);
});

describeDb('P11-B192 records engine: the place in the evidence of a step is its actor’s', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let manager: WebSession;
  const gpsKeys = new Map<string, string[]>();
  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'SFW');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, admin, { threshold: 5000 });
    const keys = ['view', 'create', 'update'].map((a) => `entity.asset.${a}`);
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', [...keys, 'form.submission.create']);
    await grantToRole(h, A.tenantId, 'MANAGER', [...keys]);
    for (const r of await h.owner.role.findMany({ where: { tenantId: A.tenantId, key: 'MANAGER' } })) {
      gpsKeys.set(r.id, r.permissionKeys);
      await h.owner.role.update({
        where: { id: r.id },
        data: { permissionKeys: r.permissionKeys.filter((k) => !k.startsWith('gps.')) },
      });
    }
    expect([...gpsKeys.values()].flat()).toContain('gps.timeline.view');
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    manager = await webLogin(h, A.code, '9876543211');
  });
  afterAll(async () => h?.close());

  it('hidden without gps.timeline.view (positionsHidden), exact with it and logged', async () => {
    const field = await login(h, A.code);
    const a = await newAsset(h, field, 100);
    const step = await req(h, 'post', `/entities/asset/records/${a.id}/transitions`, field, {
      transition: 'issue',
      operationId: randomUUID(),
      version: a.version,
      comment: 'x',
      evidence: { gps: { lat: 19.0760123, lng: 72.8777456, accuracy: 5, capturedAt: new Date().toISOString() } },
    });
    expect(step.status, JSON.stringify(step.body.error)).toBeLessThan(300);
    const logs = () => h.owner.locationAccessAudit.count({ where: { tenantId: A.tenantId, kind: 'FORM_ANSWER' } });
    const before = await logs();

    const hidden = await h.http().get(`/api/v1/entities/asset/records/${a.id}/workflow`).set(manager.headers);
    expect(hidden.status).toBe(200);
    expect(JSON.stringify(hidden.body)).not.toMatch(CANARY);
    expect(hidden.body.data.positionsHidden).toBe(true);
    const issued = (hidden.body.data.history as { action: string; evidence: Record<string, unknown> }[]).find(
      (x) => x.action === 'issue',
    )!;
    // a hidden place is null as a whole (P11-B179)
    expect(issued.evidence.gps).toBeNull();
    expect(await logs()).toBe(before);

    // the actor sees their own, not logged
    const own = await req(h, 'get', `/entities/asset/records/${a.id}/workflow`, field);
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.body)).toMatch(/19\.0760123/);
    expect(own.body.data.positionsHidden).toBeUndefined();
    expect(await logs()).toBe(before);
    // the manager with gps.timeline.view again follows them: exact, and logged
    for (const [id, keys] of gpsKeys) await h.owner.role.update({ where: { id }, data: { permissionKeys: keys } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    const again = await webLogin(h, A.code, '9876543211');
    const exact = await h.http().get(`/api/v1/entities/asset/records/${a.id}/workflow`).set(again.headers);
    expect(exact.status).toBe(200);
    expect(JSON.stringify(exact.body)).toMatch(/19\.0760123/);
    expect(exact.body.data.positionsHidden).toBeUndefined();
    expect(await logs()).toBe(before + 1);
  });
});
