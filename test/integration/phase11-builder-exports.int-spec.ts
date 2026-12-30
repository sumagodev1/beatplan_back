import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { ExportJob } from '../../src/contracts/insights.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { narrowerLine } from '../../src/insights/exports/narrower.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Meters = { value: string; over?: true };
type Cell = string | boolean | null | { code: string; label: string } | { id: string; name: string } | Meters;
type Answer = { columns: { key: string; label: string }[]; rows: { cells: Record<string, Cell> }[]; total: number };
type Job = { id: string; status: string; reason: string | null; info: { label: string; value: string }[] };

const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const BUILDER = ['portal.org.access', 'report.builder.use', 'report.standard.view'];
const FILE = ['report.export.run'];
const base = 7_000_000_000 + (Date.now() % 1_000_000_000);
const mobile = (n: number) => String(base + n);
const name = (c: Cell | undefined) => (c && typeof c === 'object' && 'name' in c ? c.name : (c as string));

/**
 * Saved views and queries of the builder as files of the export center (PHASE11_CONTRACT §5, §6; B8 "export of a view"):
 * the rows of the person's own answer cut by the keys of the file (P11-C84), whose records went into it also for grouped
 * queries, `@positions` whenever the distance of the visit is used (§4.2d), field permissions and shares checked when the
 * file is made and at every download, the export keys of a dataset, the module, and cells that a spreadsheet would run.
 */
describeDb('Phase 11 B8 — saved views and builder queries as files', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  let shop: string;
  const runner = () => h.app.get(ExportRunner);

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-builder-')),
    });
    org = await rptFix(h, 'BLX');
    const o = h.owner;
    const { tenantId } = org;
    const all = [...BUILDER, ...FILE, 'visit.record.view', 'customer.record.view', 'att.record.view'];
    const share = 'report.view.share';
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // the whole organization, files of customers too, never positions
      org: {
        name: 'Files org',
        mobile: mobile(1),
        places: [],
        grants: [{ scope: 'ORG', keys: [...all, 'customer.record.export', share] }],
      },
      // sees every visit, takes only RX1 out of the system
      exporter: {
        name: 'Files exporter',
        mobile: mobile(2),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: [...BUILDER, 'visit.record.view', 'customer.record.view'] },
          { scope: sub, keys: FILE },
        ],
      },
      // every visit, positions of RX1 (P1, P2) only
      mixed: {
        name: 'Files mixed',
        mobile: mobile(3),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: all },
          { scope: sub, keys: ['gps.timeline.view'] },
        ],
      },
      // reads shared views, builds nothing
      reader: {
        name: 'Files reader',
        mobile: mobile(4),
        places: [],
        grants: [{ scope: 'ORG', keys: ['portal.org.access', 'report.standard.view', 'visit.record.view', ...FILE] }],
      },
      // RX1 only, for everything
      lead: {
        name: 'Files lead',
        mobile: mobile(6),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys: [...BUILDER, ...FILE, 'visit.record.view', 'att.record.view'] }],
      },
      // places of the visits (a field of its own key)
      geo: {
        name: 'Files geo',
        mobile: mobile(5),
        places: [],
        grants: [
          { scope: 'ORG', keys: all },
          { scope: 'ORG', keys: ['gps.timeline.view'] },
        ],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, org.f, v);
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);

    shop = (
      await o.customer.create({
        data: {
          id: randomUUID(),
          tenantId,
          code: 'BLX-SHOP',
          name: '=SUM(1,2)',
          assignedUserId: org.p.P1!,
          lat: 19.1,
          lng: 74.5,
        },
      })
    ).id;
    const done = await o.visit.findFirstOrThrow({ where: { tenantId, completedAt: { not: null } } });
    const visit = (user: string, d: number, result: string) =>
      o.visit.create({
        data: {
          id: randomUUID(),
          tenantId,
          customerId: shop,
          userId: user,
          plannedDate: new Date(`${RPT.tue}T00:00:00Z`),
          status: done.status,
          workflowVersion: done.workflowVersion,
          source: 'UNPLANNED',
          checkInDistanceM: d,
          checkInLat: 19.0760123,
          checkInLng: 72.8777456,
          radiusResult: result,
        },
      });
    await visit(org.p.P1!, 640, 'OUTSIDE');
    await visit(org.p.P2!, 7420, 'OUTSIDE');
    await visit(org.p.P3!, 1001, 'OUTSIDE');
    await visit(org.p.P3!, 180, 'INSIDE');
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const bump = () => h.owner.tenant.update({ where: { id: org.tenantId }, data: { authzVersion: { increment: 1 } } });
  const post = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const patch = (who: string, p: string, body: object) => h.http().patch(`/api/v1${p}`).set(s[who]!.headers).send(body);
  const preview = async (who: string, query: object): Promise<Answer> => {
    const r = await post(who, '/reports/query', { query, pageSize: 100 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Answer;
  };
  const ask = async (who: string, source: object, format = 'CSV'): Promise<Job> => {
    const r = await post(who, '/reports/exports', { source, format, locale: 'en' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(ExportJob.parse(r.body.data).source).toMatchObject(
      'view' in source ? source : { query: { dataset: (source as { query: { dataset: string } }).query.dataset } },
    );
    return r.body.data as Job;
  };
  const job = async (who: string, id: string) =>
    (await h.http().get(`/api/v1/reports/exports/${id}`).set(s[who]!.headers).expect(200)).body.data as Job;
  const csv = async (who: string, id: string) => {
    const link = (await post(who, `/reports/exports/${id}/download`).expect(200)).body.data.url as string;
    const r = await h
      .http()
      .get(new URL(link, 'http://x').pathname)
      .buffer(true)
      .parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => done(null, Buffer.concat(parts)));
      })
      .expect(200);
    const text = (r.body as Buffer).toString('utf8').replace(/^\ufeff/, '');
    return { text, ...parseCsv(text, { maxRows: 5000, lowercaseHeader: false }) };
  };
  const stored = async (id: string) => {
    const j = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
    const subjects = await h.owner.exportJobSubject.findUnique({ where: { jobId: id } });
    return { definition: (j.definition as { definition: { openings?: string[][] } }).definition, subjects };
  };
  const visits = (x: object = {}) => ({
    dataset: 'visit',
    dateField: 'planned_date',
    period: WEEK,
    ...x,
    filters: [{ field: 'customer', op: 'eq', value: shop }],
  });
  const without = async (who: string, key: string) => {
    const roles = await h.owner.role.findMany({
      where: { tenantId: org.tenantId, key: { startsWith: `KFX_${ids[who]!.slice(0, 8).toUpperCase()}_` } },
    });
    for (const r of roles)
      await h.owner.role.update({
        where: { id: r.id },
        data: { permissionKeys: r.permissionKeys.filter((k) => k !== key) },
      });
    await bump();
  };

  it('a query: the rows of the preview, the distance limited with "more than" beside it, @positions, every person noted', async () => {
    const query = visits({
      period: WEEK,
      columns: [{ field: 'employee' }, { field: 'check_in_distance_m' }],
      sort: [{ by: 'employee', dir: 'ASC' }],
    });
    const shown = await preview('org', query);
    const j = await ask('org', { query });
    await runner().drain();
    expect(await job('org', j.id)).toMatchObject({ status: 'READY' });
    const { header, rows } = await csv('org', j.id);
    expect(header).toEqual([...shown.columns.map((c) => c.label), 'More than this distance']);
    const fileRows = rows.map((r) => `${r[0]}:${Number(r[1])}:${r[2]}`).sort();
    const screen = shown.rows
      .map((r) => {
        const m = r.cells.check_in_distance_m as Meters;
        return `${name(r.cells.employee)}:${Number(m.value)}:${m.over ? 'Yes' : 'No'}`;
      })
      .sort();
    expect(fileRows).toEqual(screen);
    // no exact distance of another person in the file: 7420 is the limit with "more than"
    expect(rows.some((r) => Number(r[1]) === 7420 || Number(r[1]) === 1001)).toBe(false);
    expect(fileRows).toContain('P2:1000:Yes');
    const { definition, subjects } = await stored(j.id);
    expect(definition.openings?.at(-1)).toEqual(['@positions']);
    expect(new Set(subjects!.userIds)).toEqual(new Set([org.p.P1, org.p.P2, org.p.P3]));
  }, 120_000);

  it('a grouped query names nobody in its rows: whose records went into it is noted all the same', async () => {
    const query = visits({ period: WEEK, groupBy: [{ field: 'customer' }], aggregates: [{ fn: 'COUNT' }] });
    const j = await ask('org', { query }, 'XLSX');
    await runner().drain();
    expect(await job('org', j.id)).toMatchObject({ status: 'READY', rows: 1 });
    const { definition, subjects } = await stored(j.id);
    expect(new Set(subjects!.userIds)).toEqual(new Set([org.p.P1, org.p.P2, org.p.P3]));
    // no distance used: no opening of positions
    expect(definition.openings).toHaveLength(1);
  }, 120_000);

  it('P11-C84: the scope of report.export.run cuts the rows, and the job says that the file can have fewer', async () => {
    const query = visits({ period: WEEK, columns: [{ field: 'employee' }] });
    expect((await preview('exporter', query)).total).toBe(4);
    const j = await ask('exporter', { query });
    expect(j.info).toContainEqual(narrowerLine('en'));
    await runner().drain();
    const { rows } = await csv('exporter', j.id);
    expect(rows.map((r) => r[0]).sort()).toEqual(['P1', 'P2']);
    const { subjects } = await stored(j.id);
    expect(new Set(subjects!.userIds)).toEqual(new Set([org.p.P1, org.p.P2]));
    // the same keys everywhere: no sentence
    expect((await ask('org', { query })).info).not.toContainEqual(narrowerLine('en'));
  }, 120_000);

  it('the export key of a dataset: customers need customer.record.export; cells a spreadsheet would run are text', async () => {
    const query = { dataset: 'customer', columns: [{ field: 'name' }, { field: 'code' }] };
    const no = await post('mixed', '/reports/exports', { source: { query }, format: 'CSV' });
    expect(no.status, JSON.stringify(no.body)).toBe(403);
    const j = await ask('org', { query });
    await runner().drain();
    const { text, rows } = await csv('org', j.id);
    expect(rows.find((r) => r[1] === 'BLX-SHOP')?.[0]).toBe("'=SUM(1,2)");
    expect(text).not.toMatch(/(^|[\r\n,])=SUM/);
  }, 120_000);

  it('a view shared with everybody: its file for a reader; once the share is taken away, no download', async () => {
    const made = await post('org', '/reports/views', {
      view: {
        source: 'BUILDER',
        name: 'Shop visits',
        query: visits({ period: WEEK, columns: [{ field: 'employee' }] }),
      },
      share: { visibility: 'SHARED', roleIds: [] },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const view = made.body.data as { id: string; version: number };
    const j = await ask('reader', { view: view.id });
    await runner().drain();
    expect(await job('reader', j.id)).toMatchObject({ status: 'READY' });
    expect((await csv('reader', j.id)).rows).toHaveLength(4);
    // "Create it again" asks the view anew
    const again = await post('reader', `/reports/exports/${j.id}/repeat`);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    const unshared = await patch('org', `/reports/views/${view.id}`, {
      version: view.version,
      share: { visibility: 'PRIVATE', roleIds: [] },
    });
    expect(unshared.status, JSON.stringify(unshared.body)).toBe(200);
    expect((await post('reader', `/reports/exports/${j.id}/download`)).status).toBe(403);
    // the view of somebody else: as its address, not found
    const mine = await post('reader', '/reports/exports', { source: { view: view.id }, format: 'CSV' });
    expect(mine.status).toBe(404);
  }, 120_000);

  it('a standard view is the file of its report; a view naming somebody outside the scope has no file (§5.4)', async () => {
    const save = async (filters: object) => {
      const r = await post('org', '/reports/views', {
        view: { source: 'STANDARD', name: `RPT-01 ${randomUUID().slice(0, 6)}`, report: 'RPT-01', query: { filters } },
        share: { visibility: 'SHARED', roleIds: [] },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return (r.body.data as { id: string }).id;
    };
    const week = await save({ period: WEEK });
    const j = await ask('lead', { view: week });
    await runner().drain();
    expect(await job('lead', j.id)).toMatchObject({ status: 'READY' });
    const { rows } = await csv('lead', j.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain('P3');
    const p3 = await save({ period: WEEK, userId: org.p.P3 });
    const no = await post('lead', '/reports/exports', { source: { view: p3 }, format: 'CSV' });
    expect(no.status).toBe(403);
    expect(no.body.error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'VIEW_RESTRICTED' } });
    // an own query naming somebody outside the scope: as if there were nobody
    const q = visits({ columns: [{ field: 'employee' }], filters: [] });
    const outside = await post('lead', '/reports/exports', {
      source: { query: { ...q, filters: [{ field: 'employee', op: 'eq', value: org.p.P3 }] } },
      format: 'CSV',
    });
    expect(outside.status).toBe(404);
  }, 120_000);

  it('a field of its own key: in the file while the key holds; taken away, the download is refused; positions logged', async () => {
    const query = visits({ period: WEEK, columns: [{ field: 'employee' }, { field: 'check_in_lat' }] });
    const logs = () =>
      h.owner.locationAccessAudit.count({ where: { tenantId: org.tenantId, actorUserId: ids.geo!, kind: 'EXPORT' } });
    const before = await logs();
    const j = await ask('geo', { query });
    await runner().drain();
    expect(await job('geo', j.id)).toMatchObject({ status: 'READY' });
    const lat = (await csv('geo', j.id)).rows.map((r) => Number(r[1]));
    expect(lat).toHaveLength(4);
    expect(lat.every((x) => Math.abs(x - 19.076) < 0.01)).toBe(true);
    expect(await logs()).toBeGreaterThan(before);
    await without('geo', 'gps.timeline.view');
    expect((await post('geo', `/reports/exports/${j.id}/download`)).status).toBe(403);
  }, 120_000);

  it('@positions: a file with exact distances is refused once the person may no longer follow those people', async () => {
    const query = visits({ period: WEEK, columns: [{ field: 'employee' }, { field: 'check_in_distance_m' }] });
    const j = await ask('mixed', { query });
    await runner().drain();
    expect(await job('mixed', j.id)).toMatchObject({ status: 'READY' });
    const { rows } = await csv('mixed', j.id);
    // P2's distance is exact for mixed (RX1), P3's limited
    expect(rows.some((r) => r[0] === 'P2' && Number(r[1]) === 7420 && r[2] === 'No')).toBe(true);
    expect(rows.some((r) => r[0] === 'P3' && Number(r[1]) === 1000 && r[2] === 'Yes')).toBe(true);
    expect(rows.some((r) => Number(r[1]) === 1001)).toBe(false);
    expect((await stored(j.id)).definition.openings?.at(-1)).toEqual(['@positions']);
    await without('mixed', 'gps.timeline.view');
    expect((await post('mixed', `/reports/exports/${j.id}/download`)).status).toBe(403);
  }, 120_000);

  it('the builder module is needed for a query; a request is checked as one', async () => {
    const off = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: org.tenantId, featureKey: 'report_builder', enabled: false },
    });
    const ent = () =>
      h.owner.tenant.update({ where: { id: org.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await ent();
    try {
      const r = await post('org', '/reports/exports', {
        source: { query: visits({ columns: [{ field: 'employee' }] }) },
        format: 'CSV',
      });
      expect(r.status).toBe(403);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: off.id } });
      await ent();
    }
    const bad = await post('org', '/reports/exports', {
      source: { query: { dataset: 'visit', nope: 1 } },
      format: 'CSV',
    });
    expect(bad.status).toBe(400);
    const sum = await post('org', '/reports/exports', {
      source: {
        query: visits({ groupBy: [{ field: 'employee' }], aggregates: [{ fn: 'SUM', field: 'check_in_distance_m' }] }),
      },
      format: 'CSV',
    });
    expect(sum.status).toBe(400);
    expect(JSON.stringify(sum.body.error)).toContain('AGGREGATE_NOT_ALLOWED');
  });

  it('a key taken away while the file waits: the job ends with ACCESS_LOST, nothing is written', async () => {
    const j = await ask('org', { query: { dataset: 'customer', columns: [{ field: 'name' }] } });
    await without('org', 'customer.record.export');
    await runner().drain();
    expect(await h.owner.exportJob.findUniqueOrThrow({ where: { id: j.id } })).toMatchObject({
      status: 'CANCELLED',
      reason: 'ACCESS_LOST',
      fileId: null,
    });
  });
});
