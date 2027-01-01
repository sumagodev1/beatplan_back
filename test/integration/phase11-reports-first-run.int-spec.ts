import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { DEMO_ROLES, ROLE_TEMPLATES } from '../../prisma/seed-rbac.js';
import { STANDARD_REPORTS } from '../../prisma/seed-reports.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { addFixViewer, grantFix } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Column = { key: string; label: string; sortable: boolean };
type Sort = { key: string; dir: 'ASC' | 'DESC' };
type Table = { columns: Column[]; defaultColumns: string[]; hiddenFields: string[]; defaultSort: Sort };
type Definition = Table & { defaultPeriod: string; detail: Table | null };
type Line = { key: string; cells: Record<string, unknown>; reasons?: Record<string, string> };
type Run = {
  columns: Column[];
  rows: Line[];
  totals: { cells: Record<string, unknown> };
  pagination: { total: number };
  hiddenFields?: string[];
  hiddenPeople?: true;
};
const sub = 'REPORTING_SUBTREE' as const;
const STANDARD = ['portal.org.access', 'report.standard.view'];
const FIGURES = ['RPT-14', 'RPT-16', 'RPT-17'];

/**
 * The first look at every standard report, as the web does it: the list, the definition, then a run with what the
 * definition offers (§8.2b). For every default role that can open reports on the web.
 */
describeDb('Phase 11 B6c — the first run of every report, for every default role', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const roles = [...ROLE_TEMPLATES.filter((r) => !r.platformOnly), ...DEMO_ROLES]
    .filter((r) => STANDARD.every((k) => r.permissionKeys.includes(k)))
    .map((r) => ({
      key: r.key,
      scope: r.dataScope as 'ORG' | 'OWN' | typeof sub | 'TERRITORY_SUBTREE',
      depth: 'scopeMaxDepth' in r ? r.scopeMaxDepth : null,
      keys: r.permissionKeys,
    }));

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-first-run-')),
    });
    org = await rptFix(h, 'RPO');
    const both: [string, string][] = [
      ['ORG_REPORTING', org.n.RX!],
      ['TERRITORY', org.f.nodes.area],
    ];
    const admin = ROLE_TEMPLATES.find((r) => r.key === 'ORG_ADMIN')!.permissionKeys;
    const viewers: Record<string, Omit<Parameters<typeof addFixViewer>[2], 'name' | 'mobile'>> = Object.fromEntries([
      ...roles.map((r) => [
        r.key,
        { places: both, grants: [{ scope: r.scope, depth: r.depth ?? undefined, keys: r.keys }] },
      ]),
      // every key, but only for the people and nodes below RX, or for the territory
      ['team', { places: both, grants: [{ scope: sub, keys: admin }] }],
      ['territory', { places: both, grants: [{ scope: 'TERRITORY_SUBTREE', keys: admin }] }],
      // only the key for the data of all reports, for RX1
      [
        'data',
        {
          places: [['ORG_REPORTING', org.n.RX1!]],
          grants: [{ scope: sub, keys: [...STANDARD, 'report.data.view', 'report.export.run'] }],
        },
      ],
      // the reports of the whole organization, their data only for RX1
      [
        'mixed',
        {
          places: [['ORG_REPORTING', org.n.RX1!]],
          grants: [
            { scope: 'ORG', keys: STANDARD },
            { scope: sub, keys: ['report.data.view'] },
          ],
        },
      ],
      // visits and attendance, but no plans: the default order of RPT-14 is closed
      [
        'some',
        {
          places: [],
          grants: [{ scope: 'ORG', keys: [...STANDARD, 'visit.record.view', 'att.record.view'] }],
        },
      ],
    ]) as never;
    const mobiles: Record<string, string> = {};
    for (const [i, [k, v]] of Object.entries(viewers).entries()) {
      mobiles[k] = `90000085${String(i).padStart(2, '0')}`;
      await addFixViewer(h, org.f, { ...v, name: `First ${k}`, mobile: mobiles[k] });
    }
    // P1 themself, with every key but only for their own work
    await grantFix(h, org.f, org.p.P1!, [{ scope: 'OWN', keys: admin }]);
    mobiles.self = (await h.owner.user.findUniqueOrThrow({ where: { id: org.p.P1 } })).mobile!;
    s.admin = await org.start();
    for (const [k, mobile] of Object.entries(mobiles)) s[k] = await webLogin(h, org.f.T.code, mobile, DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const list = async (who: string) => {
    const r = await h.http().get('/api/v1/reports').set(s[who]!.headers);
    expect(r.status).toBe(200);
    return (r.body.data.reports as { code: string }[]).map((x) => x.code);
  };
  const definition = async (who: string, code: string) => {
    const r = await h.http().get(`/api/v1/reports/${code}`).set(s[who]!.headers);
    expect(r.status, `${who} ${code}`).toBe(200);
    return r.body.data as Definition;
  };
  const post = (who: string, code: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1/reports/${code}/run`)
      .set(s[who]!.headers)
      .send({ pageSize: 100, ...body });
  const run = async (who: string, code: string, body: object = {}): Promise<Run> => {
    const r = await post(who, code, body);
    expect(r.status, `${who} ${code} ${JSON.stringify(r.body)}`).toBe(200);
    return r.body.data as Run;
  };
  const send = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const names = (r: Run, key: string) => r.rows.map((x) => (x.cells[key] as { name: string }).name).sort();

  it('the default roles that open reports are the ones checked here', () => {
    expect(roles.map((r) => r.key)).toEqual(
      expect.arrayContaining(['ORG_ADMIN', 'BUSINESS_HEAD', 'AUDITOR', 'MIS_ANALYST']),
    );
  });

  it.each([...roles.map((r) => r.key), 'team', 'territory', 'data', 'some'])(
    '%s: every report of the list opens with its own order and columns',
    async (who) => {
      const wrong: string[] = [];
      const codes = await list(who);
      expect(codes.length).toBeGreaterThan(0);
      for (const code of codes) {
        const def = await definition(who, code);
        for (const t of [def, ...(def.detail ? [def.detail] : [])])
          if (!t.columns.find((c) => c.key === t.defaultSort.key)?.sortable)
            wrong.push(`${code}: the order ${t.defaultSort.key} is not a column of the caller`);
        // the web leaves the order out until somebody chooses one; choosing the named one must be the same
        const period = { preset: def.defaultPeriod };
        for (const body of [
          { filters: { period } },
          { filters: { period }, columns: def.defaultColumns, sort: def.defaultSort },
        ]) {
          const r = await post(who, code, body);
          if (r.status !== 200) wrong.push(`${code}: ${r.status} ${JSON.stringify(r.body.error?.details ?? r.body)}`);
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  it('an auditor sees the reports made of figures with every value but the locations (P11-B204)', async () => {
    for (const who of ['AUDITOR', 'MIS_ANALYST'])
      for (const code of FIGURES) {
        const def = await definition(who, code);
        const mine = await run(who, code);
        expect(mine.columns.map((c) => c.key)).toEqual(def.defaultColumns);
        const full = await run('admin', code, { columns: def.defaultColumns });
        expect(mine.rows.length, code).toBeGreaterThan(0);
        expect(mine.rows, `${who} ${code}`).toEqual(full.rows);
        expect(mine.totals).toEqual(full.totals);
        // what nobody has (a figure that is switched off), and the distance
        const off = (await definition('admin', code)).hiddenFields;
        expect(def.hiddenFields.filter((x) => !off.includes(x))).toEqual(code === 'RPT-17' ? [] : ['Distance']);
        for (const x of mine.rows) expect(Object.values(x.reasons ?? {})).not.toContain('NOT_OPEN');
      }
  });

  it('the rows are those of the key that opens them, never of a wider one', async () => {
    const active = (r: Run) => names(r, 'person').filter((n) => !n.startsWith('First'));
    expect(active(await run('data', 'RPT-14'))).toEqual(['P1', 'P2']);
    expect(active(await run('mixed', 'RPT-14'))).toEqual(['P1', 'P2']);
    expect(active(await run('mixed', 'RPT-14', { q: 'P3' }))).toEqual([]);
    const { levelId } = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: org.n.RX1! } });
    const level = (await h.owner.hierarchyLevel.findUniqueOrThrow({ where: { id: levelId } })).key;
    for (const who of ['data', 'mixed'])
      expect(names(await run(who, 'RPT-16', { filters: { level: [level] } }), 'node'), who).toEqual(['RX1']);
    expect((await post('data', 'RPT-17')).body.error.details).toEqual({ tree: 'TERRITORY' });
    // a node outside is not there for them
    expect((await post('mixed', 'RPT-14', { filters: { nodeId: org.n.RX2 } })).status).toBe(404);
  });

  it('with the data key alone the file has the same rows as the screen', async () => {
    const shown = await run('data', 'RPT-14');
    const asked = await send('data', '/reports/exports', {
      source: { report: 'RPT-14' },
      filters: { period: { preset: (await definition('data', 'RPT-14')).defaultPeriod } },
      format: 'CSV',
      locale: 'en',
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    await h.app.get(ExportRunner).drain();
    const id = asked.body.data.id as string;
    const job = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
    expect([job.status, job.rowCount]).toEqual(['READY', shown.rows.length]);
    const { userIds } = await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: id } });
    expect([...userIds].sort()).toEqual(shown.rows.map((x) => x.key).sort());
  });

  it('without the key of the default order: the name, then the figures that are open; the closed order stays refused', async () => {
    const def = await definition('some', 'RPT-14');
    const keys = def.columns.map((c) => c.key);
    expect(keys).toContain('attendance_pct');
    expect(keys).toContain('completed_visits');
    for (const closed of ['visit_adherence_pct', 'planned_visits']) expect(keys).not.toContain(closed);
    expect(def.defaultSort).toEqual({ key: 'person', dir: 'ASC' });
    const r = await run('some', 'RPT-14');
    expect(r.rows.length).toBeGreaterThan(0);
    // only the name is asked for: the rows are still there
    expect((await run('some', 'RPT-14', { columns: ['person'] })).rows.map((x) => x.key)).toEqual(
      r.rows.map((x) => x.key),
    );
    const refused = await post('some', 'RPT-14', { sort: { key: 'visit_adherence_pct', dir: 'DESC' } });
    expect([refused.status, refused.body.error.details]).toEqual([
      403,
      { reason: 'FIELD_NOT_ALLOWED', field: 'visit_adherence_pct' },
    ]);
    // whoever may see the figure keeps the report's own order
    expect((await definition('admin', 'RPT-14')).defaultSort).toEqual({ key: 'visit_adherence_pct', dir: 'DESC' });
  });

  it('a figure that the organization switched off is no default order for anybody', async () => {
    const where = { tenantId: org.tenantId, code: 'visit_adherence_pct' };
    await h.owner.kpiDefinition.updateMany({ where, data: { active: false } });
    try {
      expect((await definition('admin', 'RPT-14')).defaultSort).toEqual({ key: 'person', dir: 'ASC' });
      expect((await run('admin', 'RPT-14')).rows.length).toBeGreaterThan(0);
    } finally {
      await h.owner.kpiDefinition.updateMany({ where, data: { active: true } });
    }
  });

  it('my own name as the filter for the employee is accepted, also when I see only my own work', async () => {
    const codes = ['01', '05', '08', '09', '10', '11', '12', '13', '14', '15', '18', '21', '22', '23', '24'].map(
      (n) => `RPT-${n}`,
    );
    expect(await list('self')).toEqual(expect.arrayContaining(codes));
    let rows = 0;
    for (const code of codes) {
      // targets are those of one week
      const period = { from: code === 'RPT-23' ? RPT.mon : RPT.before, to: RPT.sun };
      const all = await run('self', code, { filters: { period } });
      const mine = await run('self', code, { filters: { period, userId: org.p.P1 } });
      expect(mine.rows, code).toEqual(all.rows);
      expect(mine.totals, code).toEqual(all.totals);
      rows += mine.rows.length;
      // anybody else is not there for them, and neither is a node
      expect((await post('self', code, { filters: { period, userId: org.p.P2 } })).status, code).toBe(404);
      const node = await post('self', code, { filters: { period, userId: org.p.P1, nodeId: org.n.RX1 } });
      // the audit trail has no filter for a node at all
      expect(node.status, code).toBe(code === 'RPT-21' ? 400 : 404);
    }
    expect(rows).toBeGreaterThan(0);
    const period = { from: RPT.before, to: RPT.sun };
    // and as a file
    for (const code of ['RPT-01', 'RPT-14', 'RPT-21']) {
      const asked = await send('self', '/reports/exports', {
        source: { report: code },
        filters: { period, userId: org.p.P1 },
        format: 'CSV',
        locale: 'en',
      });
      expect(asked.status, JSON.stringify(asked.body)).toBe(202);
      await h.app.get(ExportRunner).drain();
      const job = await h.owner.exportJob.findUniqueOrThrow({ where: { id: asked.body.data.id as string } });
      const shown = await run('self', code, { filters: { period } });
      expect([job.status, job.rowCount], code).toEqual(['READY', shown.pagination.total]);
    }
  });

  it('RPT-15: no two columns with the same name (Due is the moment, Due tasks the number)', async () => {
    for (const code of await list('admin')) {
      const labels = (await definition('admin', code)).columns.map((c) => c.label);
      expect(
        labels.filter((x, i) => labels.indexOf(x) !== i),
        code,
      ).toEqual([]);
    }
    const labels = (await definition('admin', 'RPT-15')).columns.map((c) => c.label);
    expect(labels).toEqual(expect.arrayContaining(['Due', 'Due tasks']));
  });

  it('every report that a team or a territory may export ends as a file, and downloads', async () => {
    const wrong: string[] = [];
    const seen = new Set<string>();
    for (const who of ['team', 'territory'])
      for (const code of await list(who)) {
        const preset = (await definition(who, code)).defaultPeriod;
        const asked = await send(who, '/reports/exports', {
          source: { report: code },
          filters: { period: { preset } },
          format: 'CSV',
          locale: 'en',
        });
        if (asked.status !== 202) {
          wrong.push(`${who} ${code}: ${asked.status} ${JSON.stringify(asked.body.error)}`);
          continue;
        }
        await h.app.get(ExportRunner).drain();
        const id = asked.body.data.id as string;
        const job = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
        if (job.status !== 'READY') wrong.push(`${who} ${code}: ${job.status} ${job.reason ?? ''} ${job.error ?? ''}`);
        else if ((await send(who, `/reports/exports/${id}/download`)).status !== 200)
          wrong.push(`${who} ${code}: not downloaded`);
        seen.add(code);
      }
    expect(wrong).toEqual([]);
    expect([...seen].sort()).toEqual(
      STANDARD_REPORTS.filter((r) => r.available)
        .map((r) => r.code)
        .sort(),
    );
  }, 180_000);
});
