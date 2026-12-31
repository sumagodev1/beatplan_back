import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { entityPermissionRows, ENTITY_MODULE } from '../../src/entities/entity-permissions.js';
import { BuilderExportSource } from '../../src/insights/builder/builder-export-source.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import type { ExportFinish } from '../../src/insights/exports/source.js';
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

type Line = { label: string; value: string };
type Job = { id: string; info: Line[] };
type Meters = { value: string; over?: true };
type Answer = { rows: { cells: Record<string, unknown> }[]; total: number; totals: Record<string, Meters> };
const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const BUILDER = ['portal.org.access', 'report.builder.use', 'report.standard.view'];
const FILE = ['report.export.run'];
const ENTITY = ['entity.revasset.view', 'entity.revorder.view'];

/**
 * Files of saved views and builder queries, second review of B8-joint (P11-B181): what a file says of the filters of a
 * shared view, owners of datasets that need any one of them, related records of rollups as an opening of their own,
 * totals and subtotals, and no positions in rollups.
 */
describeDb('Phase 11 B8 — files of builder views, review', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  let shop: string;
  const finished: ExportFinish[] = [];

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-builder-r-')),
    });
    org = await rptFix(h, 'BLR');
    const o = h.owner;
    const { tenantId } = org;
    // two entities of the organization: an asset and its service orders
    const L = (en: string) => ({ en, hi: en, mr: en });
    const text = (key: string) => ({ key, type: 'text', labels: L(key), maxLength: 100 });
    for (const [key, definition] of [
      ['revasset', { schema: { schemaVersion: 1, fields: [text('tag')] }, ownerMode: 'CREATOR' }],
      [
        'revorder',
        {
          schema: {
            schemaVersion: 1,
            fields: [
              text('note'),
              { key: 'amount', type: 'number', labels: L('amount') },
              { ...text('secret'), sensitive: true, permission: 'entity.revorder.update' },
            ],
          },
          relations: [{ key: 'asset', target: 'revasset', labels: L('Asset'), cardinality: 'MANY' }],
          ownerMode: 'CREATOR',
        },
      ],
    ] as const) {
      const id = randomUUID();
      await o.dynamicEntity.create({
        data: {
          id,
          tenantId,
          key,
          labels: L(key),
          pluralLabels: L(key),
          status: 'ACTIVE',
          publishedVersion: 1,
          draft: definition as never,
          draftDirty: false,
          version: 2,
        },
      });
      await o.dynamicEntityVersion.create({
        data: { tenantId, entityId: id, entityKey: key, version: 1, definition: definition as never, reason: 'rev' },
      });
      for (const p of entityPermissionRows(key, L(key)))
        await o.tenantPermission.create({
          data: {
            tenantId,
            key: p.key,
            entityKey: key,
            action: p.action,
            labels: p.labels as never,
            channel: p.channel,
            sensitive: p.sensitive,
            sortOrder: p.sortOrder,
            moduleKey: ENTITY_MODULE,
            isActive: true,
          },
        });
    }
    const all = [
      ...BUILDER,
      ...FILE,
      'visit.record.view',
      'customer.record.view',
      'customer.record.export',
      'issue.record.view',
    ];
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      org: {
        name: 'Rvw org',
        mobile: '9000009311',
        places: [],
        grants: [{ scope: 'ORG', keys: [...all, 'report.view.share', ...ENTITY, 'entity.revorder.update'] }],
      },
      // the records of RX1 only, no sensitive field
      sub: {
        name: 'Rvw sub',
        mobile: '9000009315',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys: [...BUILDER, ...FILE, ...ENTITY] }],
      },
      // the assets, not their orders
      asset: {
        name: 'Rvw asset',
        mobile: '9000009316',
        places: [],
        grants: [{ scope: 'ORG', keys: [...BUILDER, 'entity.revasset.view'] }],
      },
      other: { name: 'Rvw other', mobile: '9000009312', places: [], grants: [{ scope: 'ORG', keys: all }] },
      lead: {
        name: 'Rvw lead',
        mobile: '9000009313',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys: all }],
      },
      roll: {
        name: 'Rvw roll',
        mobile: '9000009314',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: [...BUILDER, ...FILE, 'entity.revasset.view'] },
          { scope: 'ORG', keys: ['entity.revorder.view'] },
        ],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, org.f, v);
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
    shop = org.shop;
    const done = await o.visit.findFirstOrThrow({ where: { tenantId, completedAt: { not: null } } });
    for (const [u, d] of [
      ['P1', 640],
      ['P2', 7420],
      ['P3', 1001],
    ] as const)
      await o.visit.create({
        data: {
          id: randomUUID(),
          tenantId,
          customerId: shop,
          userId: org.p[u]!,
          plannedDate: new Date(`${RPT.tue}T00:00:00Z`),
          status: done.status,
          workflowVersion: done.workflowVersion,
          source: 'UNPLANNED',
          checkInDistanceM: d,
          radiusResult: 'OUTSIDE',
        },
      });
    const src = h.app.get(BuilderExportSource);
    const fin = src.finish.bind(src);
    src.finish = async (...a: Parameters<typeof fin>) => {
      const r = await fin(...a);
      finished.push(r);
      return r;
    };
  }, 300_000);
  afterAll(async () => {
    await h.close();
  });

  const post = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (who: string, p: string) => h.http().get(`/api/v1${p}`).set(s[who]!.headers);
  const preview = async (who: string, query: object, page = 1) => {
    const r = await post(who, '/reports/query', { query, page, pageSize: 100 });
    return r.body.data as Answer;
  };
  const ask = async (who: string, source: object, format = 'CSV') => {
    const r = await post(who, '/reports/exports', { source, format, locale: 'en' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    return r.body.data as Job;
  };
  const drain = () => h.app.get(ExportRunner).drain();
  const row = (id: string) => h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  /** Runs it to its end, also when it is made a second time after a pause */
  const run = async (id: string) => {
    for (let i = 0; i < 4; i++) {
      await drain();
      const j = await row(id);
      if (!['QUEUED', 'RUNNING'].includes(j.status)) return j;
      await h.owner.exportJob.update({ where: { id }, data: { notBefore: null } });
    }
    return row(id);
  };
  const csv = async (who: string, id: string) => {
    const l = await post(who, `/reports/exports/${id}/download`);
    if (l.status !== 200) return { status: l.status, code: l.body.error?.code, rows: [] as string[][] };
    const r = await h
      .http()
      .get(new URL(l.body.data.url, 'http://x').pathname)
      .buffer(true)
      .parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => done(null, Buffer.concat(parts)));
      });
    const t = (r.body as Buffer).toString('utf8').replace(/^\ufeff/, '');
    return {
      status: 200,
      code: null,
      rows: parseCsv(t, { maxRows: 50000, lowercaseHeader: false }).rows,
    };
  };
  const share = async (query: object, name: string) => {
    const r = await post('org', '/reports/views', {
      view: { source: 'BUILDER', name, query },
      share: { visibility: 'SHARED', roleIds: [] },
    });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return r.body.data as { id: string };
  };

  const line = (j: { info: { label: string; value: string }[] }, label: string) =>
    j.info.find((x) => x.label === label)?.value;

  it('a shared view: the file names the filters as the person may read them', async () => {
    const q = {
      dataset: 'customer',
      columns: [{ field: 'code' }],
      filters: [
        { field: 'name', op: 'contains', value: 'Shop of P1' },
        { field: 'phone', op: 'contains', value: '98' },
        { field: 'email', op: 'isEmpty' },
      ],
    };
    const v = await share(q, 'Rvw hidden');
    const j = await ask('other', { view: v.id }, 'XLSX');
    for (const info of [j, (await get('other', `/reports/exports/${j.id}`)).body.data as Job]) {
      expect(line(info, 'Name')).toBe('contains Hidden');
      expect(line(info, 'Phone')).toBe('contains Hidden');
      expect(line(info, 'E-mail')).toBe('is empty');
      expect(JSON.stringify(info)).not.toContain('Shop of P1');
    }
    expect((await run(j.id)).status).toBe('READY');
    // the owner reads their own words, in the language of the file
    const mine = await ask('org', { view: v.id }, 'XLSX');
    expect(line(mine, 'Name')).toBe('contains Shop of P1');
    const hi = (await post('org', '/reports/exports', { source: { view: v.id }, format: 'CSV', locale: 'hi' })).body
      .data;
    expect(line(hi, 'नाम')).toBe('में शामिल है Shop of P1');
    expect(line(hi, 'ई-मेल')).toBe('खाली है');
  }, 120_000);

  it('a record of two people of whom one is outside: the file is noted with the one inside', async () => {
    const mk = (title: string, a: string, b: string) =>
      h.owner.issue.create({
        data: { tenantId: org.tenantId, title, status: 'OPEN', workflowVersion: 1, raisedByUserId: a, ownerUserId: b },
      });
    await mk('Rvw inside', org.p.P1!, org.p.P2!);
    await mk('Rvw half', org.p.P1!, org.p.P3!);
    const q = { dataset: 'issue', columns: [{ field: 'title' }] };
    const grouped = { dataset: 'issue', groupBy: [{ field: 'status' }], aggregates: [{ fn: 'COUNT' }] };
    for (const query of [q, grouped]) {
      const j = await ask('lead', { query });
      const e = await run(j.id);
      expect([e.status, e.reason]).toEqual(['READY', null]);
      const subj = await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: j.id } });
      expect(subj.userIds).toContain(org.p.P1);
      expect(subj.userIds).not.toContain(org.p.P3);
      expect((await csv('lead', j.id)).status).toBe(200);
    }
  }, 180_000);

  it('totals of a limited distance keep "more than", in the language of the file; subtotals say Total', async () => {
    const q = {
      dataset: 'visit',
      dateField: 'planned_date',
      period: WEEK,
      groupBy: [{ field: 'employee' }],
      aggregates: [{ fn: 'MAX', field: 'check_in_distance_m' }, { fn: 'COUNT' }],
    };
    const p = await preview('org', q);
    expect(p.totals['aggregate:0']).toMatchObject({ over: true });
    for (const [locale, words] of [
      ['en', 'More than this distance'],
      ['hi', 'इस दूरी से अधिक'],
    ] as const) {
      finished.length = 0;
      const j = (await post('org', '/reports/exports', { source: { query: q }, format: 'XLSX', locale })).body
        .data as Job;
      expect((await run(j.id)).status).toBe('READY');
      const totals = finished[0]!.totals!;
      expect(totals[0]!.value).toBe(`${p.totals['aggregate:0']!.value} (${words})`);
    }
    const two = {
      dataset: 'visit',
      dateField: 'planned_date',
      period: WEEK,
      groupBy: [{ field: 'employee' }, { field: 'radius_result' }],
      aggregates: [{ fn: 'COUNT' }],
    };
    const j = await ask('org', { query: two });
    expect((await run(j.id)).status).toBe('READY');
    const { rows } = await csv('org', j.id);
    const totals = rows.filter((r) => r[1] === 'Total');
    const people = new Set(rows.map((r) => r[0]));
    expect(totals.length).toBe(people.size);
    const preview2 = await preview('org', two);
    expect(rows.length).toBe(preview2.total);
  }, 180_000);

  it('a shared view shows nobody else the filters of its rollups that they may not read (§5.4)', async () => {
    const filters = [
      { field: 'data.note', op: 'contains', value: 'Rvw private' },
      { field: 'owner', op: 'eq', value: org.p.P3 },
      { field: 'data.secret', op: 'eq', value: 'Rvw secret' },
    ];
    const q = {
      dataset: 'record:revasset',
      columns: [{ field: 'data.tag' }],
      rollups: [{ relation: 'revorder.asset', fn: 'COUNT', filters }],
    };
    const v = await share(q, 'Rvw rollup filters');
    const seen = async (who: string) => {
      const r = await get(who, `/reports/views/${v.id}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return (r.body.data as { query: { rollups: { filters: unknown[] }[] } }).query.rollups[0]!.filters;
    };
    expect(await seen('org')).toEqual(filters);
    expect(await seen('sub')).toEqual([
      { field: 'data.note', op: 'contains', value: { hidden: true } },
      { field: 'owner', op: 'eq', value: { restricted: true } },
      { field: 'data.secret', op: 'eq', value: { hidden: true } },
    ]);
    // nor does a file of it, which also has no rows (a limit outside the person's access, §5.4)
    const r = await post('sub', '/reports/exports', { source: { view: v.id }, format: 'CSV', locale: 'en' });
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain('Rvw private');

    // somebody who may not open the orders: every value of the rollup's filters is hidden, as for a dataset gone
    const hidden = filters.map((x) => ({ ...x, value: { hidden: true } }));
    expect(await seen('asset')).toEqual(hidden);

    // a field removed from the form since: what it held is shown to nobody but the owner (query and rollups)
    const gone = { field: 'data.gone', op: 'eq', value: 'Rvw gone' };
    const row = await h.owner.savedReportView.findUniqueOrThrow({ where: { id: v.id } });
    const stored = row.query as { filters?: object[]; rollups: { filters: object[] }[] };
    await h.owner.savedReportView.update({
      where: { id: v.id },
      data: {
        query: {
          ...stored,
          filters: [...(stored.filters ?? []), gone],
          rollups: [{ ...stored.rollups[0]!, filters: [...stored.rollups[0]!.filters, gone] }],
        } as never,
      },
    });
    const both = async (who: string) => {
      const b = await get(who, `/reports/views/${v.id}`);
      expect(b.status, JSON.stringify(b.body)).toBe(200);
      const qq = (b.body.data as { query: { filters: unknown[]; rollups: { filters: unknown[] }[] } }).query;
      return [qq.filters.at(-1), qq.rollups[0]!.filters.at(-1)];
    };
    expect(await both('org')).toEqual([gone, gone]);
    const masked = { ...gone, value: { hidden: true } };
    expect(await both('sub')).toEqual([masked, masked]);
    expect(await both('asset')).toEqual([masked, masked]);
    expect(JSON.stringify((await get('asset', `/reports/views/${v.id}`)).body)).not.toContain('Rvw gone');
  }, 120_000);

  it('related records of a rollup: their owners are noted with an opening of their own', async () => {
    const { tenantId } = org;
    const rec = (entityKey: string, owner: string, data: object) =>
      h.owner.entityRecord.create({
        data: { tenantId, entityKey, entityVersion: 1, title: 'x', data: data as never, ownerUserId: owner },
      });
    const asset = await rec('revasset', org.p.P1!, { tag: 'A1' });
    for (const [u, amount] of [
      ['P1', 10],
      ['P3', 500],
    ] as const) {
      const r = await rec('revorder', org.p[u]!, { amount });
      await h.owner
        .$executeRaw`INSERT INTO entity_relations (id, tenant_id, entity_key, relation_key, from_record_id, target, to_id)
        VALUES (gen_random_uuid(), ${tenantId}::uuid, 'revorder', 'asset', ${r.id}::uuid, 'revasset', ${asset.id}::uuid)`;
    }
    const q = {
      dataset: 'record:revasset',
      columns: [{ field: 'data.tag' }],
      rollups: [
        { relation: 'revorder.asset', fn: 'SUM', field: 'data.amount' },
        { relation: 'revorder.asset', fn: 'COUNT', filters: [{ field: 'data.note', op: 'contains', value: 'x' }] },
      ],
    };
    const j = await ask('roll', { query: q });
    expect(j.info.find((x) => x.label.endsWith('– note'))?.value).toBe('contains x');
    expect((await run(j.id)).status).toBe('READY');
    expect((await csv('roll', j.id)).rows).toEqual([['A1', '510.00', '0']]);
    const subj = await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: j.id } });
    expect(subj.userIds).toContain(org.p.P3);
    // the orders of RX1 only from now on; the assets stay open for the whole organization
    const roles = await h.owner.role.findMany({
      where: { tenantId, permissionKeys: { has: 'entity.revorder.view' }, key: { startsWith: 'KFX_' } },
    });
    for (const r of roles) await h.owner.role.update({ where: { id: r.id }, data: { dataScope: sub } });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
    expect((await preview('roll', q)).rows[0]!.cells['rollup:0']).not.toBe('510.00');
    expect(await csv('roll', j.id)).toMatchObject({ status: 403, code: 'EXPORT_SCOPE_CHANGED' });
    for (const r of roles) await h.owner.role.update({ where: { id: r.id }, data: { dataScope: 'ORG' } });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
  }, 180_000);

  it('a position in a rollup is refused for everybody (also without the key of positions)', async () => {
    const q = {
      dataset: 'record:revasset',
      columns: [{ field: 'data.tag' }],
      rollups: [{ relation: 'revorder.asset', fn: 'MAX', field: 'lat' }],
    };
    for (const p of ['/reports/query', '/reports/exports']) {
      const r = await post(
        'roll',
        p,
        p === '/reports/query' ? { query: q, page: 1, pageSize: 25 } : { source: { query: q }, format: 'CSV' },
      );
      expect(r.status).toBe(400);
      expect(r.body.error.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: 'rollups.0.field', code: 'AGGREGATE_NOT_ALLOWED' })]),
      );
    }
    // nor does the builder offer one: with the key of positions the record's own lat and lng are fields, a relation's not
    const { tenantId } = org;
    const roles = await h.owner.userRole.findMany({ where: { tenantId, userId: ids.roll }, select: { roleId: true } });
    const role = await h.owner.role.findFirstOrThrow({
      where: { id: { in: roles.map((r) => r.roleId) }, permissionKeys: { has: 'entity.revasset.view' } },
    });
    await h.owner.role.update({
      where: { id: role.id },
      data: { permissionKeys: [...role.permissionKeys, 'gps.timeline.view'] },
    });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
    try {
      const meta = await get('roll', '/reports/datasets/record:revasset');
      expect(meta.status, JSON.stringify(meta.body)).toBe(200);
      const data = meta.body.data as {
        fields: { key: string }[];
        relations: { key: string; fields: { key: string }[] }[];
      };
      expect(data.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['lat', 'lng']));
      const rel = data.relations.find((r) => r.key === 'revorder.asset')!;
      expect(rel.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['data.amount']));
      expect(rel.fields.map((f) => f.key)).not.toContain('lat');
      expect(rel.fields.map((f) => f.key)).not.toContain('lng');
    } finally {
      await h.owner.role.update({ where: { id: role.id }, data: { permissionKeys: role.permissionKeys } });
      await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
    }
  }, 60_000);
});
