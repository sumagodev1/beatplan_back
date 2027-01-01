import { randomUUID } from 'node:crypto';
import { UserLifecycleHooks } from '../../src/common/lifecycle/user-lifecycle.js';
import { dropPrivateViews, handOver } from '../../src/insights/builder/views-lifecycle.js';
import { PrismaService, withTenantTx } from '../../src/prisma/prisma.service.js';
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

type View = {
  id: string;
  name: string;
  source: string;
  report: string | null;
  query: { filters: { field?: string; op?: string; value?: unknown }[] | Record<string, unknown> } & Record<
    string,
    unknown
  >;
  withheld: boolean;
  owner: { id: string | null; name: string };
  mine: boolean;
  visibility: string;
  roleIds: string[];
  system: boolean;
  canEdit: boolean;
  canShare: boolean;
  version: number;
};
type Cell = string | boolean | null | { id: string; name: string } | { code: string; label: string };
type Answer = {
  columns: { key: string }[];
  rows: { cells: Record<string, Cell> }[];
  total: number;
  totals: Record<string, Cell>;
  hiddenFields: string[];
  limited: boolean;
  restricted: boolean;
};
type RunResult = { builder: Answer; report: { rows: unknown[] }; restricted: boolean };
const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const base = 7_000_000_000 + (Date.now() % 1_000_000_000);
const mobile = (n: number) => String(base + n);
const name = (c: Cell | undefined) => (c && typeof c === 'object' && 'name' in c ? c.name : JSON.stringify(c));

/** Saved views and their sharing (PHASE11_CONTRACT §5.4, B8): the table of §5.4 line by line. */
describeDb('Phase 11 B8 — saved views and sharing', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    h = await createHarness();
    org = await rptFix(h, 'BLV');
    const P = ['portal.org.access', 'report.standard.view'];
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      owner: {
        name: 'View owner',
        mobile: mobile(1),
        places: [],
        grants: [
          {
            scope: 'ORG',
            keys: [
              ...P,
              'report.builder.use',
              'report.view.share',
              'att.record.view',
              'customer.record.view',
              'gps.timeline.view',
            ],
          },
        ],
      },
      // report.view.share with ORG scope: manages shared views of others
      manager: {
        name: 'View manager',
        mobile: mobile(2),
        places: [],
        grants: [{ scope: 'ORG', keys: [...P, 'report.builder.use', 'report.view.share', 'att.record.view'] }],
      },
      lead: {
        name: 'View lead',
        mobile: mobile(3),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys: [...P, 'report.builder.use', 'att.record.view', 'customer.record.view'] }],
      },
      // may run shared views, not change them
      reader: {
        name: 'View reader',
        mobile: mobile(4),
        places: [],
        grants: [{ scope: 'ORG', keys: [...P, 'att.record.view', 'customer.record.view'] }],
      },
      // no key of attendance
      novisit: {
        name: 'View without attendance',
        mobile: mobile(5),
        places: [],
        grants: [{ scope: 'ORG', keys: [...P, 'report.builder.use', 'visit.record.view'] }],
      },
      // report.view.share, but only for RX1
      subshare: {
        name: 'View subtree sharer',
        mobile: mobile(6),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys: [...P, 'report.builder.use', 'report.view.share', 'att.record.view'] }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, org.f, v);
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const api = (who: string) => {
    const http = h.http();
    const headers = s[who]!.headers;
    return {
      get: (path: string) => http.get(`/api/v1/reports${path}`).set(headers),
      post: (path: string, body: object = {}) =>
        http.post(`/api/v1/reports${path}`).set(headers).set('Idempotency-Key', randomUUID()).send(body),
      patch: (path: string, body: object) => http.patch(`/api/v1/reports${path}`).set(headers).send(body),
      del: (path: string) => http.delete(`/api/v1/reports${path}`).set(headers),
    };
  };
  let n = 0;
  const builderView = (query: object, extra: object = {}) => ({
    view: { source: 'BUILDER', name: `View ${++n}`, query: { dataset: 'attendance_day', period: WEEK, ...query } },
    ...extra,
  });
  const save = async (who: string, body: object): Promise<View> => {
    const r = await api(who).post('/views', body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data as View;
  };
  const shared = { share: { visibility: 'SHARED', roleIds: [] } };
  const roleOf = async (who: string) =>
    (await h.owner.userRole.findFirstOrThrow({ where: { userId: ids[who]! } })).roleId;
  const run = async (who: string, id: string, status = 200) => {
    const r = await api(who).post(`/views/${id}/run`, { pageSize: 100 });
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body.data as RunResult;
  };
  const people = (a: { rows: { cells: Record<string, Cell> }[] }) =>
    [...new Set(a.rows.map((r) => name(r.cells.employee)))].sort();
  const listed = async (who: string) => ((await api(who).get('/views')).body.data.views as View[]).map((v) => v.id);

  // ───────────────────────────── own views ─────────────────────────────

  it('saves, lists, reads, renames with its version and deletes an own view; names are unique per owner', async () => {
    const o = api('owner');
    const v = await save('owner', builderView({ columns: [{ field: 'date' }, { field: 'employee' }] }));
    expect(v).toMatchObject({ mine: true, visibility: 'PRIVATE', canEdit: true, canShare: true, version: 1 });
    expect(v.owner.name).toBe('View owner');
    expect(await listed('owner')).toContain(v.id);
    const got = await o.get(`/views/${v.id}`);
    expect([got.status, got.body.data.withheld]).toEqual([200, false]);

    const renamed = await o.patch(`/views/${v.id}`, { version: 1, name: 'Week register' });
    expect([renamed.status, renamed.body.data.version, renamed.body.data.name]).toEqual([200, 2, 'Week register']);
    const stale = await o.patch(`/views/${v.id}`, { version: 1, name: 'Again' });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'CONFLICT']);
    // the same name in another case is the same name
    const dup = await o.post('/views', {
      view: { ...builderView({ columns: [{ field: 'date' }] }).view, name: 'WEEK REGISTER' },
    });
    expect([dup.status, dup.body.error.code]).toEqual([409, 'DUPLICATE']);
    // another person may use it
    await save('manager', { view: { ...builderView({ columns: [{ field: 'date' }] }).view, name: 'Week register' } });

    // a view is checked as an own query when saved
    const bad = await o.post('/views', builderView({ columns: [{ field: 'nothing' }] }));
    expect([bad.status, bad.body.error.details?.[0]?.code ?? bad.body.error.code]).toEqual([400, 'UNKNOWN_FIELD']);
    const p3 = await api('lead').post(
      '/views',
      builderView({ columns: [{ field: 'date' }], filters: [{ field: 'employee', op: 'in', value: [org.p.P3] }] }),
    );
    expect(p3.status).toBe(404);

    const del = await o.del(`/views/${v.id}`);
    expect([del.status, del.body.data.deleted]).toEqual([200, true]);
    expect((await o.get(`/views/${v.id}`)).status).toBe(404);
    expect((await o.get('/views/not-an-id')).status).toBe(404);
    const audit = await h.owner.auditLog.findMany({
      where: { tenantId: org.tenantId, entityId: v.id },
      select: { action: true },
    });
    expect(audit.map((a) => a.action).sort()).toEqual(
      ['report.view.created', 'report.view.deleted', 'report.view.updated'].sort(),
    );
  });

  it('a private view is nobody else’s: not listed, its address 404', async () => {
    const v = await save('owner', builderView({ columns: [{ field: 'date' }] }));
    expect(await listed('manager')).not.toContain(v.id);
    for (const who of ['manager', 'lead', 'reader']) {
      expect((await api(who).get(`/views/${v.id}`)).status).toBe(404);
      expect((await api(who).post(`/views/${v.id}/run`)).status).toBe(404);
    }
    expect((await api('manager').patch(`/views/${v.id}`, { version: 1, name: 'Mine now' })).status).toBe(404);
  });

  // ───────────────────────────── sharing ─────────────────────────────

  it('sharing needs report.view.share and active roles of the organization', async () => {
    const lead = await api('lead').post('/views', builderView({ columns: [{ field: 'date' }] }, shared));
    expect([lead.status, lead.body.error.details.missing]).toEqual([403, ['report.view.share']]);
    // nor may a private view of the lead be shared afterwards
    const mine = await save('lead', builderView({ columns: [{ field: 'date' }] }));
    expect((await api('lead').patch(`/views/${mine.id}`, { version: 1, ...shared })).status).toBe(403);

    const draft = await h.owner.role.create({
      data: { tenantId: org.tenantId, key: `BLV_DRAFT_${n}`, name: 'Draft', status: 'DRAFT', permissionKeys: [] },
    });
    const gone = await h.owner.role.create({
      data: {
        tenantId: org.tenantId,
        key: `BLV_GONE_${n}`,
        name: 'Gone',
        status: 'ACTIVE',
        permissionKeys: [],
        deletedAt: new Date(),
      },
    });
    const good = await roleOf('lead');
    for (const bad of [draft.id, gone.id, randomUUID()]) {
      const r = await api('owner').post(
        '/views',
        builderView({ columns: [{ field: 'date' }] }, { share: { visibility: 'SHARED', roleIds: [good, bad] } }),
      );
      expect([r.status, r.body.error.code, r.body.error.details]).toEqual([
        400,
        'VALIDATION_FAILED',
        [{ path: 'share.roleIds.1', code: 'NOT_FOUND', params: { list: 'roles' } }],
      ]);
    }
    const priv = await api('owner').post(
      '/views',
      builderView({ columns: [{ field: 'date' }] }, { share: { visibility: 'PRIVATE', roleIds: [good] } }),
    );
    expect(priv.status).toBe(400);
  });

  it('a role from another organization is not a role of this one', async () => {
    const other = await rptFix(h, 'BLW');
    const foreign = (await h.owner.role.findFirstOrThrow({ where: { tenantId: other.tenantId, status: 'ACTIVE' } })).id;
    const r = await api('owner').post(
      '/views',
      builderView({ columns: [{ field: 'date' }] }, { share: { visibility: 'SHARED', roleIds: [foreign] } }),
    );
    expect([r.status, r.body.error.details?.[0]?.path]).toEqual([400, 'share.roleIds.0']);
  });

  it('§5.4 a smaller scope: only the rows in it, with "Shows what you may see"', async () => {
    const v = await save('owner', builderView({ columns: [{ field: 'date' }, { field: 'employee' }] }, shared));
    const own = await run('owner', v.id);
    const lead = await run('lead', v.id);
    expect(own.builder.limited).toBe(false);
    expect(lead.builder.limited).toBe(true);
    expect(people(lead.builder)).toEqual(['Old', 'P1', 'P2']);
    expect(people(own.builder)).toEqual(expect.arrayContaining(['Old', 'P1', 'P2', 'P3']));
    expect(own.builder.total).toBeGreaterThan(lead.builder.total);
    // grouped: totals are those of my rows
    const g = await save(
      'owner',
      builderView({ groupBy: [{ field: 'employee' }], aggregates: [{ fn: 'COUNT' }] }, shared),
    );
    const total = (x: { totals: Record<string, Cell> }) => Number(x.totals['aggregate:0']);
    const leadOwn = await h
      .http()
      .post('/api/v1/reports/query')
      .set(s.lead!.headers)
      .send({
        query: {
          dataset: 'attendance_day',
          period: WEEK,
          groupBy: [{ field: 'employee' }],
          aggregates: [{ fn: 'COUNT' }],
        },
      });
    expect(total((await run('lead', g.id)).builder)).toBe(total(leadOwn.body.data));
    expect(total((await run('lead', g.id)).builder)).toBeLessThan(10);
    expect(total((await run('owner', g.id)).builder)).toBe(10);
  });

  it('§5.4 no view key or module for the dataset: not in the list, its address 404', async () => {
    const v = await save('owner', builderView({ columns: [{ field: 'date' }] }, shared));
    expect(await listed('lead')).toContain(v.id);
    expect(await listed('novisit')).not.toContain(v.id);
    expect((await api('novisit').get(`/views/${v.id}`)).status).toBe(404);
    expect((await api('novisit').post(`/views/${v.id}/run`)).status).toBe(404);
    expect((await api('novisit').post(`/views/${v.id}/copy`)).status).toBe(404);
    // without the builder's module nobody opens a builder view
    const off = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: org.tenantId, featureKey: 'report_builder', enabled: false },
    });
    const bump = () =>
      h.owner.tenant.update({ where: { id: org.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await bump();
    try {
      expect(await listed('owner')).not.toContain(v.id);
      expect((await api('lead').post(`/views/${v.id}/run`)).status).toBe(404);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: off.id } });
      await bump();
    }
  });

  it('§5.4 no permission for one field: the column, a group or sort is left out (P11-B202); a filter on it is refused', async () => {
    const lat = 'Check-in latitude';
    const col = await save('owner', builderView({ columns: [{ field: 'date' }, { field: 'check_in_lat' }] }, shared));
    const r = await run('lead', col.id);
    expect(r.builder.hiddenFields).toEqual([lat]);
    expect(r.builder.columns.map((c: { key: string }) => c.key)).not.toContain('check_in_lat');
    expect((await run('owner', col.id)).builder.hiddenFields).toEqual([]);
    // P11-B202 (review): a sort on it goes and the field is named, as in the detail and the copy
    const sorted = await save(
      'owner',
      builderView({ columns: [{ field: 'date' }], sort: [{ by: 'check_in_lat', dir: 'ASC' }] }, shared),
    );
    expect((await run('lead', sorted.id)).builder.hiddenFields).toEqual([lat]);
    for (const q of [{ columns: [{ field: 'date' }], filters: [{ field: 'check_in_lat', op: 'isNotEmpty' }] }]) {
      const v = await save('owner', builderView(q, shared));
      const x = await api('lead').post(`/views/${v.id}/run`);
      expect([x.status, x.body.error.details.reason, x.body.error.details.label]).toEqual([
        403,
        'FIELD_NOT_ALLOWED',
        lat,
      ]);
    }
    // nothing but closed columns left: refused as well
    const only = await save('owner', builderView({ columns: [{ field: 'check_in_lat' }] }, shared));
    expect((await api('lead').post(`/views/${only.id}/run`)).status).toBe(403);
  });

  it('§5.4 a filter outside the scope: no rows and no name; the view shows { restricted: true }; a copy goes without it', async () => {
    const q = {
      columns: [{ field: 'date' }, { field: 'employee' }],
      filters: [{ field: 'employee', op: 'in', value: [org.p.P1, org.p.P3] }],
    };
    const v = await save('owner', builderView(q, shared));
    const own = await run('owner', v.id);
    expect([own.restricted, people(own.builder)]).toEqual([false, ['P1', 'P3']]);
    const lead = await run('lead', v.id);
    expect([lead.restricted, lead.builder.rows, lead.builder.total]).toEqual([true, [], 0]);
    expect(JSON.stringify(lead)).not.toContain('P3');

    const seen = (await api('lead').get(`/views/${v.id}`)).body.data as View;
    expect(seen.withheld).toBe(true);
    expect((seen.query.filters as { value: unknown }[])[0]!.value).toEqual([org.p.P1, { restricted: true }]);
    expect(JSON.stringify(seen)).not.toContain(org.p.P3!);
    const mine = (await api('owner').get(`/views/${v.id}`)).body.data as View;
    expect([mine.withheld, (mine.query.filters as { value: unknown }[])[0]!.value]).toEqual([
      false,
      [org.p.P1, org.p.P3],
    ]);

    const copy = await api('lead').post(`/views/${v.id}/copy`);
    expect([copy.status, copy.body.data.dropped]).toEqual([201, ['Employee']]);
    expect(copy.body.data.view).toMatchObject({ mine: true, visibility: 'PRIVATE', name: v.name });
    const kept = (await api('lead').get(`/views/${copy.body.data.view.id}`)).body.data as View;
    expect((kept.query.filters as { value: unknown }[])[0]!.value).toEqual([org.p.P1]);
    expect(people((await run('lead', kept.id)).builder)).toEqual(['P1']);
    // a second copy gets a free name
    const again = await api('lead').post(`/views/${v.id}/copy`);
    expect(again.body.data.view.name).toBe(`${v.name} (2)`);
  });

  it('a copy, and a view of a person who leaves, find a free name whatever signs the name has', async () => {
    const person = await h.owner.user.findUniqueOrThrow({ where: { id: ids.manager! } });
    for (const signs of ['North\\South', 'Ends with \\', '50% of_all', '\\%_', `${'x'.repeat(109)}😀 long`]) {
      const v = await save('owner', { view: { ...builderView({ columns: [{ field: 'date' }] }).view, name: signs } });
      const base = signs.length > 110 ? 'x'.repeat(109) : signs;
      for (const n of [2, 3]) {
        const copy = await api('owner').post(`/views/${v.id}/copy`);
        expect([copy.status, copy.body.data?.view.name], `${signs} ${n}`).toEqual([201, `${base} (${n})`]);
      }
      // the organization has a view of this name already
      const row = {
        tenantId: org.tenantId,
        name: signs,
        source: 'BUILDER',
        query: v.query,
        visibility: 'SHARED',
      } as const;
      const kept = await h.owner.savedReportView.create({ data: { ...row, ownerUserId: null } as never });
      const left = await h.owner.savedReportView.create({ data: { ...row, ownerUserId: person.id } as never });
      await withTenantTx(h.owner, org.tenantId, (tx) => handOver(tx, org.tenantId, person.id));
      const now = await h.owner.savedReportView.findUniqueOrThrow({ where: { id: left.id } });
      expect([now.ownerUserId, now.name]).toEqual([null, `${base} (2)`]);
      await h.owner.savedReportView.deleteMany({ where: { id: { in: [kept.id, left.id] } } });
    }
  });

  it('§5.4 free text on a name, phone or e-mail field is hidden for everybody but the owner', async () => {
    const v = await save('owner', {
      view: {
        source: 'BUILDER',
        name: 'Shops by name',
        query: {
          dataset: 'customer',
          columns: [{ field: 'name' }],
          filters: [
            { field: 'name', op: 'contains', value: 'sho' },
            { field: 'phone', op: 'isNotEmpty' },
          ],
        },
      },
      ...shared,
    });
    const other = (await api('reader').get(`/views/${v.id}`)).body.data as View;
    const f = other.query.filters as { field: string; value?: unknown }[];
    expect([other.withheld, f[0]!.value, f[1]!.value]).toEqual([true, { hidden: true }, undefined]);
    expect(JSON.stringify(other)).not.toContain('sho');
    const own = (await api('owner').get(`/views/${v.id}`)).body.data as View;
    expect((own.query.filters as { value: unknown }[])[0]!.value).toBe('sho');
    // the run still uses the owner's question
    expect((await run('reader', v.id)).builder.total).toBe((await run('owner', v.id)).builder.total);
    // reader has no report.builder.use: no copy; lead copies without it
    expect((await api('reader').post(`/views/${v.id}/copy`)).status).toBe(403);
    const copy = await api('lead').post(`/views/${v.id}/copy`, { name: 'My shops' });
    expect([copy.status, copy.body.data.dropped]).toEqual([201, ['Name']]);
    const kept = (await api('lead').get(`/views/${copy.body.data.view.id}`)).body.data as View;
    expect((kept.query.filters as { field: string }[]).map((x) => x.field)).toEqual(['phone']);
  });

  it('§5.4 without report.builder.use a shared view can be opened and run, not changed', async () => {
    const v = await save('owner', builderView({ columns: [{ field: 'date' }] }, shared));
    const got = (await api('reader').get(`/views/${v.id}`)).body.data as View;
    expect([got.canEdit, got.canShare, got.mine, got.roleIds]).toEqual([false, false, false, []]);
    expect((await run('reader', v.id)).builder.total).toBe(10);
    expect((await api('reader').patch(`/views/${v.id}`, { version: 1, name: 'x' })).status).toBe(403);
    expect((await api('reader').del(`/views/${v.id}`)).status).toBe(403);
    expect((await api('reader').post('/views', builderView({ columns: [{ field: 'date' }] }))).status).toBe(403);
  });

  it('shared with a role: only its holders; the owner or report.view.share with ORG scope may change it', async () => {
    const role = await roleOf('lead');
    const v = await save(
      'owner',
      builderView({ columns: [{ field: 'date' }] }, { share: { visibility: 'SHARED', roleIds: [role] } }),
    );
    expect(v.roleIds).toEqual([role]);
    expect(await listed('lead')).toContain(v.id);
    expect(await listed('reader')).not.toContain(v.id);
    expect((await api('reader').post(`/views/${v.id}/run`)).status).toBe(404);
    // the manager may reach it only when it is theirs to manage: a role view of others is not shared with them
    expect((await api('manager').get(`/views/${v.id}`)).status).toBe(404);

    const all = await save('owner', builderView({ columns: [{ field: 'date' }] }, shared));
    const m = (await api('manager').get(`/views/${all.id}`)).body.data as View;
    expect([m.canEdit, m.canShare]).toEqual([true, true]);
    const changed = await api('manager').patch(`/views/${all.id}`, { version: 1, name: 'Renamed by the manager' });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    // the lead is no sharer; the sharer of RX1 has no ORG scope
    expect((await api('lead').patch(`/views/${all.id}`, { version: 2, name: 'x' })).status).toBe(403);
    const sub = await api('subshare').patch(`/views/${all.id}`, { version: 2, name: 'x' });
    expect([sub.status, sub.body.error.details.reason]).toEqual([403, 'NOT_OWNER']);
    // back to private: shared no more
    const priv = await api('owner').patch(`/views/${all.id}`, {
      version: 2,
      share: { visibility: 'PRIVATE', roleIds: [] },
    });
    expect(priv.status).toBe(200);
    expect(await listed('lead')).not.toContain(all.id);
    const actions = await h.owner.auditLog.findMany({ where: { entityId: all.id }, select: { action: true } });
    expect(actions.map((a) => a.action)).toContain('report.view.shared');
  });

  it('a shared view appears in the catalogue of reports of others', async () => {
    const v = await save('owner', builderView({ columns: [{ field: 'date' }] }, shared));
    const cat = async (who: string) =>
      ((await api(who).get('')).body.data.views as { id: string; report: string | null }[]).map((x) => x.id);
    expect(await cat('lead')).toContain(v.id);
    expect(await cat('owner')).not.toContain(v.id);
    expect(await cat('novisit')).not.toContain(v.id);
  });

  // ───────────────────────────── system views ─────────────────────────────

  it('system views: open with report.standard.view and the dataset keys, also without the builder module; hidden, never changed', async () => {
    const views = async (who: string) =>
      ((await api(who).get('/views')).body.data.views as View[]).filter((v) => v.system);
    const reader = await views('reader');
    expect(reader.map((v) => v.name).sort()).toEqual([
      'Missed-punch corrections',
      // the organization of this test calls a customer "Outlet"
      'Outlet onboarding and verification',
    ]);
    const corrections = reader.find((v) => v.name === 'Missed-punch corrections')!;
    expect([corrections.canEdit, corrections.owner.id, corrections.mine]).toEqual([false, null, false]);
    expect((await run('reader', corrections.id)).builder.columns.length).toBe(8);

    // the builder module off: system views still open, own builder views do not
    const off = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: org.tenantId, featureKey: 'report_builder', enabled: false },
    });
    const bump = () =>
      h.owner.tenant.update({ where: { id: org.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await bump();
    try {
      expect((await views('reader')).map((v) => v.id)).toContain(corrections.id);
      expect((await api('reader').post(`/views/${corrections.id}/run`)).status).toBe(200);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: off.id } });
      await bump();
    }

    // never changed, by nobody
    for (const who of ['owner', 'manager']) {
      const r = await api(who).patch(`/views/${corrections.id}`, { version: 1, name: 'Mine' });
      expect([r.status, r.body.error.details.reason]).toEqual([403, 'SYSTEM_VIEW']);
    }
    // copied: a private view of my own with its name in my language
    const copy = await api('lead').post(`/views/${corrections.id}/copy`);
    expect([copy.status, copy.body.data.view.name, copy.body.data.view.system]).toEqual([
      201,
      'Missed-punch corrections',
      false,
    ]);
    // hidden by report.view.share with ORG scope only, and it stays hidden
    expect((await api('subshare').del(`/views/${corrections.id}`)).status).toBe(403);
    expect((await api('reader').del(`/views/${corrections.id}`)).status).toBe(403);
    expect((await api('manager').del(`/views/${corrections.id}`)).status).toBe(200);
    expect((await views('reader')).map((v) => v.id)).not.toContain(corrections.id);
    expect((await views('owner')).map((v) => v.name)).not.toContain('Missed-punch corrections');
    expect((await api('reader').get(`/views/${corrections.id}`)).status).toBe(404);
  });

  // ───────────────────────────── standard views ─────────────────────────────

  it('a standard view: checked as a run of the report; a person outside the scope gives no rows', async () => {
    const view = (filters: object) => ({
      view: { source: 'STANDARD', name: `RPT-01 ${++n}`, report: 'RPT-01', query: { filters } },
      ...shared,
    });
    const all = await save('owner', view({ period: WEEK }));
    const lead = await run('lead', all.id);
    expect([lead.restricted, lead.builder, lead.report.rows.length > 0]).toEqual([false, null, true]);

    const p3 = await save('owner', view({ period: WEEK, userId: org.p.P3 }));
    const r = await run('lead', p3.id);
    expect([r.restricted, r.report]).toEqual([true, null]);
    const seen = (await api('lead').get(`/views/${p3.id}`)).body.data as View;
    expect((seen.query.filters as Record<string, unknown>).userId).toEqual({ restricted: true });
    expect((await run('owner', p3.id)).report.rows.length).toBeGreaterThan(0);
    const copy = await api('lead').post(`/views/${p3.id}/copy`);
    expect([copy.status, copy.body.data.dropped]).toEqual([201, ['userId']]);

    // unknown column, unknown report
    const bad = await api('owner').post('/views', {
      view: { source: 'STANDARD', name: 'bad', report: 'RPT-01', query: { columns: ['nothing'] } },
    });
    expect(bad.status).toBe(400);
    const none = await api('owner').post('/views', {
      view: { source: 'STANDARD', name: 'none', report: 'RPT-99', query: {} },
    });
    expect(none.status).toBe(404);
  });

  // ───────────────────────────── limits ─────────────────────────────

  it('at most 200 views per person', async () => {
    const have = await h.owner.savedReportView.count({ where: { ownerUserId: ids.manager!, deletedAt: null } });
    await h.owner.savedReportView.createMany({
      data: Array.from({ length: 200 - have }, (_, i) => ({
        tenantId: org.tenantId,
        ownerUserId: ids.manager!,
        name: `Filler ${i}`,
        source: 'BUILDER',
        query: { dataset: 'attendance_day', columns: [{ field: 'date' }] },
      })),
    });
    const r = await api('manager').post('/views', builderView({ columns: [{ field: 'date' }] }));
    expect([r.status, r.body.error.details]).toEqual([400, [{ path: 'view', code: 'TOO_MANY', params: { max: 200 } }]]);
    await h.owner.savedReportView.deleteMany({ where: { ownerUserId: ids.manager!, name: { startsWith: 'Filler ' } } });
  });

  // ───────────────────────────── the owner leaves ─────────────────────────────

  it('private views stay for LOCKED or SUSPENDED people and for a person who came back; shared views are never deleted (P11-B157)', async () => {
    const prisma = h.app.get(PrismaService);
    const later = new Date(Date.now() + 31 * 86_400_000);
    const drop = () => prisma.withTenant(org.tenantId, (tx) => dropPrivateViews(tx, org.tenantId, later));
    const make = (who: string, visibility: string) =>
      h.owner.savedReportView.create({
        data: {
          tenantId: org.tenantId,
          ownerUserId: ids[who]!,
          name: `Kept ${who} ${visibility}`,
          source: 'BUILDER',
          visibility,
          query: { dataset: 'attendance_day', columns: [{ field: 'date' }] },
        },
      });
    const reader = await make('reader', 'PRIVATE');
    const novisit = await make('novisit', 'PRIVATE');
    const mine = await make('manager', 'PRIVATE');
    const shared = await make('manager', 'SHARED');
    const alive = async (id: string) =>
      (await h.owner.savedReportView.findUniqueOrThrow({ where: { id } })).deletedAt === null;
    const status = (who: string, s: 'ACTIVE' | 'LOCKED' | 'SUSPENDED' | 'INACTIVE' | 'EXITED') =>
      h.owner.user.update({ where: { id: ids[who]! }, data: { status: s } });
    try {
      await status('reader', 'LOCKED');
      await status('novisit', 'SUSPENDED');
      // left and came back before the 30 days were over
      await status('manager', 'INACTIVE');
      await status('manager', 'ACTIVE');
      await drop();
      expect([await alive(reader.id), await alive(novisit.id), await alive(mine.id), await alive(shared.id)]).toEqual([
        true,
        true,
        true,
        true,
      ]);
      // gone for good: the private view goes, the shared one stays
      await status('manager', 'EXITED');
      await drop();
      expect([await alive(mine.id), await alive(shared.id), await alive(reader.id)]).toEqual([false, true, true]);
    } finally {
      for (const who of ['reader', 'novisit', 'manager']) await status(who, 'ACTIVE');
    }
  });

  it('when the owner leaves, shared views go to the organization and private ones are deleted after 30 days', async () => {
    const one = await save('subshare', {
      view: { ...builderView({ columns: [{ field: 'date' }] }).view, name: 'Team days' },
      ...shared,
    });
    const own = await save('subshare', builderView({ columns: [{ field: 'date' }] }));
    // the organization has a view of that name already (of somebody who left before)
    await h.owner.savedReportView.create({
      data: {
        tenantId: org.tenantId,
        ownerUserId: null,
        name: 'team days',
        source: 'BUILDER',
        visibility: 'SHARED',
        query: { dataset: 'attendance_day', columns: [{ field: 'date' }] },
      },
    });
    const prisma = h.app.get(PrismaService);
    await h.owner.user.update({ where: { id: ids.subshare! }, data: { status: 'EXITED' } });
    await prisma.withTenant(org.tenantId, (tx) =>
      h.app
        .get(UserLifecycleHooks)
        .emit(tx, { tenantId: org.tenantId, userIds: [ids.subshare!], change: 'DEACTIVATED' }),
    );
    const moved = await h.owner.savedReportView.findUniqueOrThrow({ where: { id: one.id } });
    expect([moved.ownerUserId, moved.name, moved.deletedAt]).toEqual([null, 'Team days (2)', null]);
    const seen = (await api('lead').get(`/views/${one.id}`)).body.data as View;
    expect([seen.owner, seen.mine]).toEqual([{ id: null, name: 'Organization' }, false]);
    // the manager manages it now; the lead may not change it
    expect(((await api('manager').get(`/views/${one.id}`)).body.data as View).canEdit).toBe(true);

    const drop = (now: Date) => prisma.withTenant(org.tenantId, (tx) => dropPrivateViews(tx, org.tenantId, now));
    expect(await drop(new Date())).toBe(0);
    expect(await drop(new Date(Date.now() + 31 * 86_400_000))).toBe(1);
    const gone = await h.owner.savedReportView.findUniqueOrThrow({ where: { id: own.id } });
    expect(gone.deletedAt).not.toBeNull();
    expect((await h.owner.savedReportView.findUniqueOrThrow({ where: { id: one.id } })).deletedAt).toBeNull();
  });
});
