import { randomUUID } from 'node:crypto';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const WEEK = { from: RPT.from, to: RPT.to };
const base = 7_100_000_000 + (Date.now() % 1_000_000_000);
const mobile = (n: number) => String(base + n);

/**
 * Who may share saved report views with whom (PHASE11_CONTRACT §5.4, §8 permission table; BUILD_GUIDE "save, share
 * (by role)"; P11-B201), with roles made from the default role templates: Org Admin, Business Head, Manager, Team
 * Leader. Sharing is with everybody or with roles, nothing else; the share dialog gets its roles from
 * `GET /reports/views/share-roles` (report.view.share), because the Business Head may not read the roles
 * (role.record.view). A holder of report.view.share with a small scope may share with any role: the view shares the
 * question, never the answer; a viewer outside the sharer's scope gets no rows and no names.
 */
describeDb('Phase 11 — sharing of saved report views by the default roles', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  let foreignRole: string;
  const s: Record<string, WebSession> = {};
  const role: Record<string, string> = {};

  /** A person with one role copied from a role template (keys, scope, depth, channel as the template has them). */
  const person = async (who: string, n: number, template: string | null, node: string | null, keys?: string[]) => {
    const o = h.owner;
    const tenantId = org.tenantId;
    const tpl = template ? await o.roleTemplate.findUniqueOrThrow({ where: { key: template } }) : null;
    const id = randomUUID();
    await o.user.create({
      data: { id, tenantId, employeeCode: `VS-${who}`, name: `Sharing ${who}`, mobile: mobile(n), status: 'ACTIVE' },
    });
    if (node)
      await o.nodeUserAssignment.create({
        data: {
          tenantId,
          treeKey: 'ORG_REPORTING',
          nodeId: node,
          userId: id,
          isPrimary: true,
          effectiveFrom: new Date('2026-11-01'),
        },
      });
    const known = await o.userCredential.findFirstOrThrow({ where: { tenantId } });
    await o.userCredential.create({ data: { tenantId, userId: id, passwordHash: known.passwordHash } });
    const r = await o.role.create({
      data: {
        tenantId,
        key: `VS_${who.toUpperCase()}`,
        name: `Sharing role ${who}`,
        status: 'ACTIVE',
        templateKey: template,
        dataScope: (tpl?.dataScope ?? 'REPORTING_SUBTREE') as never,
        scopeMaxDepth: tpl?.scopeMaxDepth ?? null,
        permissionKeys: tpl?.permissionKeys ?? keys!,
        calculatedChannel: tpl?.calculatedChannel ?? 'WEB',
        confirmedChannel: tpl?.calculatedChannel ?? 'WEB',
      },
    });
    await o.userRole.create({ data: { tenantId, userId: id, roleId: r.id } });
    role[who] = r.id;
    return tpl;
  };

  beforeAll(async () => {
    h = await createHarness();
    org = await rptFix(h, 'VSH');
    const tpls = {
      admin: await person('admin', 1, 'ORG_ADMIN', null),
      head: await person('head', 2, 'BUSINESS_HEAD', null),
      manager: await person('manager', 3, 'MANAGER', org.n.RX2!),
      lead: await person('lead', 4, 'TEAM_LEADER', org.n.RX2!),
    };
    // report.view.share in a role of the organization with the scope RX1 only
    await person('subshare', 5, null, org.n.RX1!, [
      'portal.org.access',
      'report.standard.view',
      'report.builder.use',
      'report.view.share',
      'att.record.view',
    ]);
    // what the templates give, as the contract's table (§8) says
    const has = (k: string) =>
      Object.entries(tpls)
        .filter(([, t]) => t!.permissionKeys.includes(k))
        .map(([w]) => w);
    expect(has('report.view.share')).toEqual(['admin', 'head']);
    expect(has('report.builder.use')).toEqual(['admin', 'head']);
    expect(has('report.standard.view')).toEqual(['admin', 'head', 'manager']);
    expect(has('role.record.view')).toEqual(['admin']);
    expect([tpls.admin!.dataScope, tpls.head!.dataScope]).toEqual(['ORG', 'ORG']);
    // a role of another organization
    const other = await seedTestTenant(h, 'VSO');
    foreignRole = (
      await h.owner.role.create({
        data: { tenantId: other.tenantId, key: 'VS_FOREIGN', name: 'Foreign', status: 'ACTIVE', permissionKeys: [] },
      })
    ).id;
    await h.owner.tenant.update({ where: { id: org.tenantId }, data: { authzVersion: { increment: 1 } } });
    for (const [i, who] of ['admin', 'head', 'manager', 'lead', 'subshare'].entries())
      s[who] = await webLogin(h, org.f.T.code, mobile(i + 1), DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const api = (who: string) => {
    const http = h.http();
    const headers = s[who]!.headers;
    return {
      get: (path: string) => http.get(`/api/v1${path}`).set(headers),
      post: (path: string, body: object = {}) =>
        http.post(`/api/v1${path}`).set(headers).set('Idempotency-Key', randomUUID()).send(body),
      patch: (path: string, body: object) => http.patch(`/api/v1${path}`).set(headers).send(body),
    };
  };
  let n = 0;
  const view = (share?: object, filters: object[] = []) => ({
    view: {
      source: 'BUILDER',
      name: `Shared ${++n}`,
      query: { dataset: 'attendance_day', period: WEEK, columns: [{ field: 'date' }, { field: 'employee' }], filters },
    },
    ...(share ? { share } : {}),
  });
  const everybody = { visibility: 'SHARED', roleIds: [] };
  const toRoles = (...ids: string[]) => ({ visibility: 'SHARED', roleIds: ids });

  it('what each default role may do: roles list, share dialog, share with everybody, share with roles', async () => {
    const answers: Record<string, number[]> = {};
    for (const who of ['admin', 'head', 'manager', 'lead']) {
      const a = api(who);
      const own = await a.post('/reports/views', view());
      answers[who] = [
        (await a.get('/admin/roles')).status,
        (await a.get('/reports/views/share-roles')).status,
        (await a.post('/reports/views', view(everybody))).status,
        (await a.post('/reports/views', view(toRoles(role.manager!)))).status,
        own.status === 201
          ? (await a.patch(`/reports/views/${own.body.data.id}`, { version: 1, share: everybody })).status
          : own.status,
      ];
    }
    expect(answers).toEqual({
      admin: [200, 200, 201, 201, 200],
      // P11-B201: no role.record.view; the share dialog has its own list of roles
      head: [403, 200, 201, 201, 200],
      // only reads reports: no report.builder.use (saving), no report.view.share
      manager: [403, 403, 403, 403, 403],
      // no report key at all
      lead: [403, 403, 403, 403, 403],
    });
    const denied = await api('manager').post('/reports/views', view(everybody));
    expect(denied.body.error.code).toBe('FORBIDDEN');
  });

  it('share-roles: active roles of this organization only, id and name, nothing about their rights', async () => {
    await h.owner.role.create({
      data: { tenantId: org.tenantId, key: 'VS_DRAFT', name: 'Draft role', status: 'DRAFT', permissionKeys: [] },
    });
    const r = await api('head').get('/reports/views/share-roles');
    const roles = r.body.data.roles as { id: string; name: string }[];
    const live = await h.owner.role.findMany({
      where: { tenantId: org.tenantId, status: 'ACTIVE', deletedAt: null },
      select: { id: true, name: true },
    });
    expect(roles.map((x) => x.id).sort()).toEqual(live.map((x) => x.id).sort());
    expect(roles.map((x) => x.id)).not.toContain(foreignRole);
    expect(roles.map((x) => x.name)).not.toContain('Draft role');
    for (const x of roles) expect(Object.keys(x).sort()).toEqual(['id', 'name']);
    expect(roles.map((x) => x.name)).toEqual(
      [...roles.map((x) => x.name)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

  it('a role of another organization or a draft role: 400; the Business Head shares by role and the role sees it', async () => {
    const foreign = await api('head').post('/reports/views', view(toRoles(foreignRole)));
    expect([foreign.status, foreign.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(foreign.body.error.details.issues ?? foreign.body.error.details).toBeTruthy();
    expect(JSON.stringify(foreign.body)).toContain('NOT_FOUND');

    const picked = (await api('head').get('/reports/views/share-roles')).body.data.roles as { id: string }[];
    expect(picked.map((x) => x.id)).toContain(role.manager);
    const v = await api('head').post('/reports/views', view(toRoles(role.manager!)));
    expect([v.status, v.body.data.roleIds]).toEqual([201, [role.manager]]);
    const seen = (await api('manager').get('/reports/views')).body.data.views as { id: string }[];
    expect(seen.map((x) => x.id)).toContain(v.body.data.id);
    // the manager reads and runs it, cannot change or share it
    expect((await api('manager').post(`/reports/views/${v.body.data.id}/run`, {})).status).toBe(200);
    expect(
      (await api('manager').patch(`/reports/views/${v.body.data.id}`, { version: 1, share: everybody })).status,
    ).toBe(403);
  });

  it("sharing beyond one's own scope shares the question, never the answer", async () => {
    // RX1's sharer may share with the Manager role (people in RX2): allowed, but the RX2 manager gets no RX1 rows
    const v = await api('subshare').post(
      '/reports/views',
      view(toRoles(role.manager!), [{ field: 'employee', op: 'in', value: [org.p.P1] }]),
    );
    expect(v.status).toBe(201);
    const id = v.body.data.id as string;
    const mine = await api('subshare').post(`/reports/views/${id}/run`, { pageSize: 100 });
    expect([mine.status, mine.body.data.restricted, mine.body.data.builder.total > 0]).toEqual([200, false, true]);
    const run = await api('manager').post(`/reports/views/${id}/run`, { pageSize: 100 });
    expect([run.status, run.body.data.restricted, run.body.data.builder.total]).toEqual([200, true, 0]);
    expect(JSON.stringify(run.body)).not.toContain('P1');
    const detail = (await api('manager').get(`/reports/views/${id}`)).body.data;
    expect(detail.query.filters[0].value).toEqual([{ restricted: true }]);
    expect(JSON.stringify(detail)).not.toContain(org.p.P1!);
    // the sharer with a small scope may not change somebody else's shared view
    const other = await api('head').post('/reports/views', view(everybody));
    const change = await api('subshare').patch(`/reports/views/${other.body.data.id}`, { version: 1, name: 'x' });
    expect([change.status, change.body.error.details.reason]).toEqual([403, 'NOT_OWNER']);
  });
});
