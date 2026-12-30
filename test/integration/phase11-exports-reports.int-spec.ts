import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { ExportJob } from '../../src/contracts/insights.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { narrowerLine } from '../../src/insights/exports/narrower.js';
import { ReportsService } from '../../src/insights/reports/reports.service.js';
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
import { readPdf } from '../support/pdf.js';

type Job = { id: string; status: string; reason: string | null; info: { label: string; value: string }[] };
type Cell = string | boolean | null | { code: string; label: string } | { id: string; name: string } | unknown[];
type Screen = {
  columns: { key: string; label: string }[];
  rows: { key: string; cells: Record<string, Cell> }[];
  totals: { cells: Record<string, string | null> };
};
const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const STANDARD = ['portal.org.access', 'report.standard.view'];

/**
 * Standard reports as files of the export center (PHASE11_CONTRACT §6, B7b): the rows and their order are those of the
 * screen, the rights are checked when the file is asked for, before every batch and at the download, location data is
 * logged before it goes into the file, and the totals stand at the end of the file.
 */
describeDb('Phase 11 B7b — a standard report as a file', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  const runner = () => h.app.get(ExportRunner);

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-reports-')),
    });
    org = await rptFix(h, 'RPE');
    const keys = [...STANDARD, 'att.record.view', 'visit.record.view', 'report.export.run'];
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // the whole organization, locations of RX1 only
      narrow: {
        name: 'File narrow',
        mobile: '9000007901',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys },
          { scope: sub, keys: ['gps.timeline.view'] },
        ],
      },
      // sees the whole organization on the screen, takes only RX1 out of the system
      exporter: {
        name: 'File exporter',
        mobile: '9000007902',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: [...STANDARD, 'att.record.view'] },
          { scope: sub, keys: ['report.export.run'] },
        ],
      },
      loser: { name: 'File loser', mobile: '9000007903', places: [], grants: [{ scope: 'ORG', keys }] },
      leaver: { name: 'File leaver', mobile: '9000007904', places: [], grants: [{ scope: 'ORG', keys }] },
      mover: {
        name: 'File mover',
        mobile: '9000007905',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, org.f, v);
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const bump = () => h.owner.tenant.update({ where: { id: org.f.tenantId }, data: { authzVersion: { increment: 1 } } });
  const post = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const screen = async (who: string, code: string, body: object): Promise<Screen> => {
    const r = await post(who, `/reports/${code}/run`, { ...body, pageSize: 100 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Screen;
  };
  const ask = async (who: string, code: string, body: object, format = 'CSV'): Promise<Job> => {
    const r = await post(who, '/reports/exports', { source: { report: code }, ...body, format, locale: 'en' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(ExportJob.parse(r.body.data)).toMatchObject({ source: { report: code } });
    return r.body.data as Job;
  };
  const job = async (who: string, id: string) =>
    (await h.http().get(`/api/v1/reports/exports/${id}`).set(s[who]!.headers).expect(200)).body.data as Job;
  const bytes = async (who: string, id: string) => {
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
    return r.body as Buffer;
  };
  const csv = async (who: string, id: string) =>
    parseCsv((await bytes(who, id)).toString('utf8').replace(/^\ufeff/, ''), { maxRows: 5000, lowercaseHeader: false });
  const nameOf = (c: Cell | undefined) =>
    c && typeof c === 'object' && 'name' in c ? c.name : typeof c === 'string' ? c : '-';
  const userId = async (name: string) =>
    (await h.owner.user.findFirstOrThrow({ where: { tenantId: org.f.tenantId, name } })).id;

  it('the rows of the screen, in its order, with its headings; the period as days; totals at the end of a PDF', async () => {
    const body = { filters: { period: WEEK, nodeId: org.n.RX }, sort: { key: 'person', dir: 'DESC' } };
    const shown = await screen('admin', 'RPT-01', body);
    const j = await ask('admin', 'RPT-01', body);
    await runner().drain();
    expect(await job('admin', j.id)).toMatchObject({ status: 'READY', rows: shown.rows.length });
    const { header, rows } = await csv('admin', j.id);
    expect(header).toEqual(shown.columns.map((c) => c.label));
    const at = (k: string) => shown.columns.findIndex((c) => c.key === k);
    expect(rows.map((r) => `${r[at('day')]} ${r[at('person')]!.replace(/ \(.*\)$/, '')}`)).toEqual(
      shown.rows.map((r) => `${r.cells.day as string} ${nameOf(r.cells.person)}`),
    );
    const info = Object.fromEntries((await job('admin', j.id)).info.map((x) => [x.label, x.value]));
    expect(info.Period).toBe(`${WEEK.from} – ${WEEK.to}`);
    expect(await h.owner.exportJob.findUniqueOrThrow({ where: { id: j.id } })).toMatchObject({
      definition: expect.objectContaining({
        definition: expect.objectContaining({
          code: 'RPT-01',
          input: expect.objectContaining({ filters: expect.objectContaining({ period: WEEK }) }),
        }),
      }),
    });

    const p = await ask('admin', 'RPT-01', body, 'PDF');
    await runner().drain();
    const text = readPdf(await bytes('admin', p.id))
      .pages.map((x) => x.text)
      .join('\n')
      .replace(/\s+/g, ' ');
    const worked = shown.columns.find((c) => c.key === 'worked')!.label;
    expect(text).toContain(`Total: ${worked}: ${shown.totals.cells.worked}`);
  });

  it('no location data: nothing goes into the location log', async () => {
    const before = await h.owner.locationAccessAudit.count({ where: { tenantId: org.f.tenantId, kind: 'EXPORT' } });
    const j = await ask('admin', 'RPT-01', { filters: { period: WEEK } });
    await runner().drain();
    expect((await job('admin', j.id)).status).toBe('READY');
    expect(await h.owner.locationAccessAudit.count({ where: { tenantId: org.f.tenantId, kind: 'EXPORT' } })).toBe(
      before,
    );
  });

  it('location data: the people of every batch are logged as an export before their rows are written', async () => {
    const shown = await screen('narrow', 'RPT-06', { filters: { period: WEEK } });
    const j = await ask('narrow', 'RPT-06', { filters: { period: WEEK } });
    await runner().drain();
    expect((await job('narrow', j.id)).status).toBe('READY');
    const logged = await h.owner.locationAccessAudit.findMany({
      where: { tenantId: org.f.tenantId, kind: 'EXPORT', actorUserId: ids.narrow },
    });
    expect(logged.length).toBeGreaterThan(0);
    const people = [...new Set(logged.flatMap((x) => x.subjectUserIds))].sort();
    const expected = [...new Set(shown.rows.map((r) => (r.cells.person as { id: string }).id))].sort();
    expect(people).toEqual(expected);
    expect(people).toEqual([await userId('P1'), await userId('P2')].sort());
    expect(logged[0]).toMatchObject({ rangeFrom: new Date(`${WEEK.from}T00:00:00Z`) });
  });

  it('a file that can hold less than the screen says so, and holds only the scope of report.export.run', async () => {
    const all = await screen('exporter', 'RPT-01', { filters: { period: WEEK } });
    const j = await ask('exporter', 'RPT-01', { filters: { period: WEEK } });
    expect(j.info).toContainEqual(narrowerLine('en'));
    await runner().drain();
    const { header, rows } = await csv('exporter', j.id);
    const person = header.indexOf(all.columns.find((c) => c.key === 'person')!.label);
    const names = [...new Set(rows.map((r) => r[person]!.replace(/ \(.*\)$/, '')))].sort();
    expect(names).toEqual(['P1', 'P2']);
    expect(new Set(all.rows.map((r) => nameOf(r.cells.person)))).toContain('P3');
  });

  it('ORG on the view keys, RX1 on report.export.run: figure columns and totals of the file are those of RX1', async () => {
    const body = { filters: { period: WEEK } };
    // `mover` holds every key on RX1 only: the file of `exporter` must be the same, figures and totals included
    const a = await ask('exporter', 'RPT-02', body);
    const b = await ask('mover', 'RPT-02', body);
    const pa = await ask('exporter', 'RPT-02', body, 'PDF');
    const pb = await ask('mover', 'RPT-02', body, 'PDF');
    await runner().drain();
    const fa = await csv('exporter', a.id);
    const fb = await csv('mover', b.id);
    const shown = await screen('exporter', 'RPT-02', body);
    const pct = fa.header.indexOf(shown.columns.find((c) => c.key === 'attendance_pct')!.label);
    expect(pct).toBeGreaterThanOrEqual(0);
    expect(fa.header).toEqual(fb.header);
    expect(fa.rows).toEqual(fb.rows);
    expect(fa.rows.some((r) => !!r[pct])).toBe(true);
    const totals = async (who: string, id: string) =>
      /Total:.*/.exec(
        readPdf(await bytes(who, id))
          .pages.map((x) => x.text)
          .join('\n')
          .replace(/\s+/g, ' '),
      )?.[0];
    const ta = await totals('exporter', pa.id);
    expect(ta).toBeTruthy();
    expect(ta).toBe(await totals('mover', pb.id));
  });

  it('a file of RPT-05 may hold a longer period than its page (fileMaxDays, P11-C90)', async () => {
    const period = { from: '2026-06-01', to: RPT.to };
    const page = await post('admin', '/reports/RPT-05/run', { filters: { period } });
    expect([page.status, page.body.error?.details?.[0]?.code]).toEqual([400, 'OUT_OF_RANGE']);
    const j = await ask('admin', 'RPT-05', { filters: { period } });
    await runner().drain();
    expect((await job('admin', j.id)).status).toBe('READY');
    expect(await h.owner.exportJob.findUniqueOrThrow({ where: { id: j.id } })).toMatchObject({
      definition: expect.objectContaining({
        definition: expect.objectContaining({
          input: expect.objectContaining({ filters: expect.objectContaining({ period }) }),
        }),
      }),
    });
    const info = Object.fromEntries((await job('admin', j.id)).info.map((x) => [x.label, x.value]));
    expect(info.Period).toBe(`${period.from} – ${period.to}`);
  }, 120_000);

  it('a key taken away before the file is made: the job ends, nothing is written', async () => {
    const j = await ask('loser', 'RPT-01', { filters: { period: WEEK } });
    await h.owner.userRole.deleteMany({ where: { userId: ids.loser } });
    await bump();
    await runner().drain();
    const done = await h.owner.exportJob.findUniqueOrThrow({ where: { id: j.id } });
    expect(done).toMatchObject({ status: 'CANCELLED', reason: 'ACCESS_LOST', fileId: null });
  });

  it('a person deactivated before the file is made: the job ends', async () => {
    const j = await ask('leaver', 'RPT-01', { filters: { period: WEEK } });
    await h.owner.user.update({ where: { id: ids.leaver }, data: { status: 'INACTIVE' } });
    await bump();
    await runner().drain();
    expect(await h.owner.exportJob.findUniqueOrThrow({ where: { id: j.id } })).toMatchObject({
      status: 'CANCELLED',
      fileId: null,
    });
  });

  it('a scope that got smaller after the file was made: the download is refused', async () => {
    const j = await ask('mover', 'RPT-01', { filters: { period: WEEK, nodeId: org.n.RX1 } });
    await runner().drain();
    expect((await job('mover', j.id)).status).toBe('READY');
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: ids.mover, treeKey: 'ORG_REPORTING' },
      data: { nodeId: org.n.RX2! },
    });
    await bump();
    const r = await post('mover', `/reports/exports/${j.id}/download`);
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: 'EXPORT_SCOPE_CHANGED' });
  });

  it('a report request is checked as one: the field of the refusal, an unknown report', async () => {
    const bad = await post('admin', '/reports/exports', {
      source: { report: 'RPT-01' },
      filters: { period: WEEK },
      format: 'ODS',
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body.error)).toContain('format');
    const unknown = await post('admin', '/reports/exports', { source: { report: 'RPT-99' }, format: 'CSV' });
    expect(unknown.status).toBe(404);
    const both = await post('admin', '/reports/exports', {
      source: { report: 'RPT-01', list: 'CUSTOMERS' },
      format: 'CSV',
    });
    expect(both.status).toBe(400);
  });

  it('a report with a figure column has no file while its figures do not follow the export keys (P11-C84)', async () => {
    const svc = h.app.get(ReportsService);
    const real = svc.prepare.bind(svc);
    let also: string[] | undefined;
    // the run of RPT-01 as one of RPT-14, 16, 17 or 23 would be: one column is a figure of FiguresService
    const spy = vi.spyOn(svc, 'prepare').mockImplementation(async (...a: Parameters<typeof real>) => {
      const r = await real(...a);
      const [first, ...rest] = r.run.columns;
      return {
        ...r,
        run: {
          ...r.run,
          columns: [{ ...first!, kpi: 'completed_visits' }, ...rest],
          c: { ...r.run.c, alsoKeys: also },
        },
      } as typeof r;
    });
    try {
      const body = { source: { report: 'RPT-01' }, filters: { period: WEEK }, format: 'CSV', locale: 'en' };
      const refused = await post('admin', '/reports/exports', body);
      expect(refused.status, JSON.stringify(refused.body)).toBe(400);
      expect(refused.body.error).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(JSON.stringify(refused.body.error)).toContain('NOT_EXPORTABLE');
      // with the export keys in the figure context it is a file like any other
      also = ['report.export.run'];
      expect((await post('admin', '/reports/exports', body)).status).toBe(202);
    } finally {
      spy.mockRestore();
    }
  });
});
