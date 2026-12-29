import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import type { DataScope } from '../../src/generated/prisma/client.js';
import { FilesService } from '../../src/files/files.service.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { ExportSources } from '../../src/insights/exports/source.js';
import { PlanStore } from '../../src/planning/plan-store.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { grantOf, intersectGrants } from '../../src/rbac/scope.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

/**
 * Security review B7b, M1 (DATA_SCOPE_RULES rule 3): an action that needs two permissions covers what is in BOTH of
 * their scopes. The people below a person and those of their territory are different groups, so "the narrower of the
 * two" is not enough. Every pair of the four scopes, for every action with two permissions, against the intersection of
 * the two single lists.
 */
const api = '/api/v1';
const SCOPES: DataScope[] = ['OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG'];
const VIEW = [
  'portal.org.access',
  'customer.record.view',
  'employee.record.view',
  'audit.log.view',
  'entity.asset.view',
];
const EXPORT = ['customer.record.export', 'report.export.run', 'audit.log.export', 'entity.asset.export'];

describeDb('Actions that need two permissions: the intersection of their scopes', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let me: WebSession;
  let meId = '';
  const people: Record<string, string> = {};
  const roles: { view: string; exp: string } = { view: '', exp: '' };
  /** Lists with the same scope for both permissions: what one scope alone covers. */
  const alone = new Map<DataScope, Record<string, string[]>>();

  const set = async (view: DataScope, exp: DataScope) => {
    await h.owner.role.update({ where: { id: roles.view }, data: { dataScope: view } });
    await h.owner.role.update({ where: { id: roles.exp }, data: { dataScope: exp } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
  };
  const get = (p: string) => h.http().get(`${api}${p}`).set(me.headers);
  const post = (p: string, body: object, s = me) =>
    h
      .http()
      .post(`${api}${p}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const column = async (p: string, name: string) => {
    const r = await get(p).buffer(true).expect(200);
    const { header, rows } = parseCsv(r.text.replace(/^\ufeff/, ''), { maxRows: 1000, lowercaseHeader: false });
    const at = header.indexOf(name);
    expect(at, `${name} in ${header.join()}`).toBeGreaterThanOrEqual(0);
    return rows.map((x) => x[at]!).sort();
  };
  const runner = (over: Partial<AppConfig> = {}) =>
    new ExportRunner(
      h.app.get(PrismaService),
      h.app.get(ExportSources),
      h.app.get(ExportAccessService),
      h.app.get(FilesService),
      h.app.get(FileStorageAdapter),
      h.app.get(EntitlementService),
      { ...h.app.get<AppConfig>(APP_CONFIG), ...over },
    );
  const ask = async (filters: object) => {
    const r = await post('/reports/exports', { source: { list: 'CUSTOMERS' }, filters, format: 'CSV' }).expect(202);
    return r.body.data.id as string;
  };
  const download = (id: string) => post(`/reports/exports/${id}/download`, {});
  const file = async (id: string) => {
    const link = (await download(id).expect(200)).body.data.url as string;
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
    return parseCsv(text, { maxRows: 1000, lowercaseHeader: false })
      .rows.map((x) => x[0]!)
      .sort();
  };
  const lists = async (): Promise<Record<string, string[]>> => {
    const id = await ask({ search: 'MX-' });
    await runner().drain();
    const background = await file(id);
    const { totalRows } = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
    expect(totalRows).toBe(background.length);
    return {
      customers: await column('/admin/customers/export?format=csv&search=MX-', 'customer_code'),
      background,
      users: await column('/admin/users/export.csv?search=MX-', 'employeeCode'),
      audit: await column('/admin/audit-logs/export.csv?action=matrix.', 'action'),
      records: await column('/entities/asset/records/export.csv', 'assetTag'),
    };
  };

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-scope-')),
    });
    A = await seedTestTenant(h, 'MXA');
    const { tenantId } = A;
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    me = await webLogin(h, A.code, '9876543211');
    meId = (await h.owner.user.findFirstOrThrow({ where: { tenantId, mobile: '9876543211' } })).id;
    await h.owner.user.update({ where: { id: meId }, data: { employeeCode: 'MX-me' } });
    // the person stands in both trees; the four others in the one, the other, both or none of the two subtrees
    const since = new Date('2026-01-01');
    const place = (userId: string, treeKey: string, nodeId: string) =>
      h.owner.nodeUserAssignment.create({
        data: { tenantId, userId, treeKey, nodeId, isPrimary: true, effectiveFrom: since },
      });
    await h.owner.nodeUserAssignment.deleteMany({ where: { userId: meId } });
    await place(meId, 'ORG_REPORTING', A.nodeIds.ORG_REPORTING!.mgr!);
    await place(meId, 'TERRITORY', A.nodeIds.TERRITORY!.state!);
    const city = A.nodeIds.TERRITORY!.city!;
    for (const [i, name] of ['line', 'area', 'both', 'none'].entries()) {
      const u = await h.owner.user.create({
        data: {
          tenantId,
          name: `Person ${name}`,
          employeeCode: `MX-${name}`,
          mobile: `987654990${i}`,
          status: 'ACTIVE',
        },
      });
      people[name] = u.id;
      if (name === 'line' || name === 'both') await place(u.id, 'ORG_REPORTING', A.nodeIds.ORG_REPORTING!.team!);
      if (name === 'area' || name === 'both') await place(u.id, 'TERRITORY', city);
    }
    people.me = meId;

    // records owned by each of them, inside the territory and outside
    const owners: [string, string | null][] = [...Object.entries(people), ['nobody', null]];
    await h.owner.customer.createMany({
      data: owners.flatMap(([name, assignedUserId]) =>
        [city, null].map((territoryNodeId) => ({
          id: randomUUID(),
          tenantId,
          code: `MX-${name}-${territoryNodeId ? 'in' : 'out'}`,
          name: 'Matrix',
          status: 'ACTIVE',
          assignedUserId,
          territoryNodeId,
        })),
      ),
    });
    // audit rows: who did it, and to whom
    await h.owner.auditLog.createMany({
      data: Object.entries(people).flatMap(([by, actorUserId]) =>
        Object.entries(people).map(([to, entityId]) => ({
          tenantId,
          actorUserId,
          action: `matrix.${by}.${to}`,
          entity: 'user',
          entityId,
        })),
      ),
    });
    const draft = await post(
      '/admin/studio/entities',
      {
        key: 'asset',
        labels: { en: 'Asset' },
        pluralLabels: { en: 'Assets' },
        definition: {
          schema: {
            schemaVersion: 1,
            fields: [{ key: 'assetTag', type: 'text', labels: { en: 'Asset tag' }, required: true }],
          },
          titleTemplate: '{assetTag}',
          searchFields: ['assetTag'],
          listColumns: ['assetTag'],
          nodeTreeKey: 'TERRITORY',
          ownerMode: 'ASSIGNED',
        },
        reason: 'test',
      },
      admin,
    ).expect(201);
    const publish = { version: draft.body.data.version, reason: 'test' };
    await post('/admin/studio/entities/asset/publish', publish, admin).expect(201);
    await grantToRole(h, tenantId, 'ORG_ADMIN', ['entity.asset.view', 'entity.asset.create']);
    let n = 0;
    for (const ownerUserId of Object.values(people))
      for (const nodeId of [city, null]) {
        const data = { assetTag: `MX-${String(++n).padStart(4, '0')}` };
        await post('/entities/asset/records', { data, ownerUserId, nodeId }, admin).expect(201);
      }

    const role = async (key: string, permissionKeys: string[]) => {
      const channel = { calculatedChannel: 'WEB', confirmedChannel: 'WEB' } as const;
      const r = await h.owner.role.create({
        data: { tenantId, key, name: key, status: 'ACTIVE', dataScope: 'OWN', permissionKeys, ...channel },
      });
      await h.owner.userRole.create({ data: { tenantId, userId: meId, roleId: r.id } });
      return r.id;
    };
    await h.owner.userRole.deleteMany({ where: { userId: meId } });
    roles.view = await role('MX_VIEW', VIEW);
    roles.exp = await role('MX_EXPORT', EXPORT);
    for (const s of SCOPES) {
      await set(s, s);
      alone.set(s, await lists());
    }
  }, 120_000);
  afterAll(async () => h?.close());

  it('the test itself: the two subtrees overlap, and neither is inside the other', () => {
    for (const [name, line] of Object.entries(alone.get('REPORTING_SUBTREE')!)) {
      const area = alone.get('TERRITORY_SUBTREE')![name]!;
      expect(line.filter((x) => area.includes(x)).length, name).toBeGreaterThan(0);
      expect(line.filter((x) => !area.includes(x)).length, name).toBeGreaterThan(0);
      expect(area.filter((x) => !line.includes(x)).length, name).toBeGreaterThan(0);
      expect(alone.get('ORG')![name]!.length, name).toBeGreaterThan(new Set([...line, ...area]).size);
    }
    expect(alone.get('OWN')!.users).toEqual(['MX-me']);
  });

  for (const view of SCOPES)
    for (const exp of SCOPES)
      if (view !== exp)
        it(`view ${view}, export ${exp}`, async () => {
          await set(view, exp);
          const got = await lists();
          for (const [name, rows] of Object.entries(got)) {
            const other = alone.get(exp)![name]!;
            expect(rows, name).toEqual(alone.get(view)![name]!.filter((x) => other.includes(x)));
          }
        });

  it('download: a file of the reporting line is refused once exporting is allowed in the territory only', async () => {
    await set('REPORTING_SUBTREE', 'REPORTING_SUBTREE');
    const [all, both, hashed] = [await ask({ search: 'MX-' }), await ask({ search: 'MX-both' }), await ask({})];
    await h.owner.exportJob.update({ where: { id: hashed }, data: { createdAt: new Date(Date.now() + 60_000) } });
    await runner({ EXPORT_JOB_MAX_SUBJECTS: 1 }).drain();
    // the two small files name their customers
    const again = [await ask({ search: 'MX-' }), await ask({ search: 'MX-both' })];
    await runner().drain();
    for (const id of [all, both, hashed, ...again]) await download(id).expect(200);
    await set('REPORTING_SUBTREE', 'TERRITORY_SUBTREE');
    const status = async (id: string) => (await download(id)).status;
    expect(await status(again[0]!)).toBe(403);
    expect(await status(again[1]!)).toBe(200); // every customer of it is in both scopes
    expect(await status(hashed)).toBe(403);
  });

  it('the filters shown with a file name nobody outside the intersection', async () => {
    const shown = async () => {
      const id = await ask({ assignedUserId: people.line });
      const j = (await get(`/reports/exports/${id}`).expect(200)).body.data as { info: { value: string }[] };
      await post(`/reports/exports/${id}/cancel`, {}).expect(200);
      return j.info.map((x) => x.value);
    };
    await set('REPORTING_SUBTREE', 'REPORTING_SUBTREE');
    expect(await shown()).toContain('Person line');
    await set('REPORTING_SUBTREE', 'TERRITORY_SUBTREE');
    expect(await shown()).not.toContain('Person line');
  });

  it('plans (owner or node): the same, for a scope with two parts', async () => {
    const store = h.app.get(PlanStore);
    const nodes = [A.nodeIds.ORG_REPORTING!.team!, null];
    const rows = Object.values(people).flatMap((owner) => nodes.map((node) => ({ id: randomUUID(), owner, node })));
    const list = (...scopes: DataScope[]) =>
      h.app.get(PrismaService).withTenant(A.tenantId, async (tx) => {
        const visible = { actorId: meId, grants: intersectGrants(scopes.map((s) => grantOf(s, null))) };
        const r = await tx.$queryRaw<{ id: string }[]>`
          SELECT p.id::text FROM (
            SELECT x.id, x.owner AS owner_user_id, x.node AS node_id, NULL::uuid AS created_by
              FROM unnest(${rows.map((x) => x.id)}::uuid[], ${rows.map((x) => x.owner)}::uuid[],
                          ${rows.map((x) => x.node)}::uuid[]) AS x(id, owner, node)) p
           WHERE ${store.planSql({ visible, actorId: meId })} ORDER BY p.id`;
        return r.map((x) => x.id);
      });
    const [line, area] = [await list('REPORTING_SUBTREE'), await list('TERRITORY_SUBTREE')];
    expect(await list('REPORTING_SUBTREE', 'TERRITORY_SUBTREE')).toEqual(line.filter((x) => area.includes(x)));
  });
});
