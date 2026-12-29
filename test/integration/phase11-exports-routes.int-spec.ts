import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { ExportDownload, ExportJob, ExportJobList, ExportOptions } from '../../src/contracts/insights.js';
import { FilesService } from '../../src/files/files.service.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { ExportSources } from '../../src/insights/exports/source.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

/** Phase 11 module B7b (PHASE11_CONTRACT §6, §13.B7b): the routes of the exports and the customer list as a source. */
const api = '/api/v1';
const url = `${api}/reports/exports`;
const CUSTOMERS = 2_300; // more than one batch

describeDb('Phase 11 B7b — export routes and customer export', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let mgr: WebSession;
  let phone: Session;
  let runner: ExportRunner;
  let mgrId = '';
  let adminId = '';

  type Body = { success: boolean; data: Record<string, unknown> & { id: string }; error: Record<string, unknown> };
  const get = (p: string, s: WebSession | Session = admin) => h.http().get(`${url}${p}`).set(s.headers);
  const post = (p: string, body: object = {}, s: WebSession | Session = admin, key: string = randomUUID()) =>
    h
      .http()
      .post(`${url}${p}`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send(body);
  const customers = (filters: object = {}, more: object = {}) => ({
    source: { list: 'CUSTOMERS' },
    filters,
    format: 'CSV',
    ...more,
  });
  const ask = async (filters: object = {}, s = admin, more: object = {}) =>
    ((await post('', customers(filters, more), s).expect(202)).body as Body).data.id;
  const job = (id: string) => h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  const another = (over: Partial<AppConfig> = {}) =>
    new ExportRunner(
      h.app.get(PrismaService),
      h.app.get(ExportSources),
      h.app.get(ExportAccessService),
      h.app.get(FilesService),
      h.app.get(FileStorageAdapter),
      h.app.get(EntitlementService),
      { ...h.app.get<AppConfig>(APP_CONFIG), ...over },
    );
  const text = async (link: string) => {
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
    return (r.body as Buffer).toString('utf8').replace(/^\ufeff/, '');
  };
  const csv = (s: string) => parseCsv(s, { maxRows: 100_000, lowercaseHeader: false });
  const fileOf = async (id: string, s = admin) =>
    csv(await text((await post(`/${id}/download`, {}, s).expect(200)).body.data.url as string));
  const direct = async (query: object = {}, s = admin) =>
    csv(
      (
        await h.http().get(`${api}/admin/customers/export`).query(query).set(s.headers).buffer(true).expect(200)
      ).text.replace(/^\ufeff/, ''),
    );
  const audits = (id: string | null, action?: string) =>
    h.owner.auditLog.findMany({
      where: {
        tenantId: A.tenantId,
        entity: 'export_job',
        entityId: id,
        ...(action ? { action: `report.export_${action}` } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
  const messages = async (id: string) =>
    (await h.owner.outboxEvent.findMany({ where: { aggregateType: 'export_job', aggregateId: id } })).map(
      (e) => e.payload as { templateKey: string; recipients: string[]; data: object },
    );
  /** Gives customers to somebody else as the product does: assignment rows and the time of the change. */
  const reassign = async (ids: string[], to: string | null) => {
    const list = await h.owner.customer.findMany({ where: { id: { in: ids } }, select: { id: true, version: true } });
    await h
      .http()
      .post(`${api}/admin/customers/reassign`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ customerIds: list.map((c) => c.id), assignedUserId: to, reason: 'test' })
      .expect(200);
  };

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-routes-')),
    });
    A = await seedTestTenant(h, 'EXR');
    B = await seedTestTenant(h, 'EXS');
    await grantToRole(h, A.tenantId, 'MANAGER', [
      'customer.record.view',
      'customer.record.export',
      'report.export.run',
    ]);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    phone = await login(h, A.code);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } })).id;
    runner = h.app.get(ExportRunner);
    const rows = Array.from({ length: CUSTOMERS }, (_, i) => ({
      id: randomUUID(),
      tenantId: A.tenantId,
      code: i % 500 === 7 ? null : `X-${String(i).padStart(5, '0')}`,
      name: i === 3 ? '=1+1' : `Customer ${i} ग्राहक`,
      customerClass: i % 2 ? 'A' : 'B',
      lat: 19.9975123 + i / 1e5,
      lng: 73.7898,
      visitEveryDays: i % 7 || null,
      status: 'ACTIVE',
      assignedUserId: i < 2_100 ? A.userId : null,
    }));
    await h.owner.customer.createMany({ data: rows });
    await h.owner.customerAssignment.createMany({
      data: rows
        .filter((r) => r.assignedUserId)
        .map((r) => ({
          tenantId: A.tenantId,
          customerId: r.id,
          userId: r.assignedUserId,
          validFrom: new Date(Date.now() - 86_400_000),
        })),
    });
  });
  afterEach(async () => {
    await h.owner.exportJob.updateMany({
      where: { status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'CANCELLED', leaseUntil: null },
    });
  });
  afterAll(async () => h?.close());

  it('ask → list → download: the same rows as the direct export, headings in the language, message and audit', async () => {
    const made = (await post('', customers({ status: 'ACTIVE' }, { locale: 'mr' })).expect(202)).body as Body;
    expect(ExportJob.parse(made.data)).toEqual(made.data); // no field that is not in the contract
    expect(made.data).toMatchObject({
      source: { list: 'CUSTOMERS' },
      filters: { status: 'ACTIVE' },
      status: 'QUEUED',
      waiting: null,
      locale: 'mr',
      canRepeat: true,
    });
    expect(made.data.info).toEqual([{ label: 'स्थिती', value: expect.any(String) as string }]);
    const { id } = made.data;
    expect((await post(`/${id}/download`).expect(409)).body.error).toMatchObject({
      code: 'EXPORT_NOT_READY',
      details: { status: 'QUEUED' },
    });
    await runner.drain();
    const list = (await get('?page=1&pageSize=5').expect(200)).body as { data: Body['data'][]; pagination: object };
    expect(ExportJobList.parse(list.data)).toEqual(list.data);
    expect(list.data[0]).toMatchObject({ id, status: 'READY' });
    expect(list.pagination).toMatchObject({ page: 1, pageSize: 5 });
    expect((await get(`/${id}`).expect(200)).body.data).toEqual(list.data[0]);
    const link = (await post(`/${id}/download`).expect(200)).body.data as object;
    expect(ExportDownload.parse(link)).toEqual(link);

    const [file, sync] = [await fileOf(id), await direct({ status: 'ACTIVE' })];
    expect(file.rows.length).toBeGreaterThanOrEqual(CUSTOMERS);
    expect(file.rows).toEqual(sync.rows);
    expect(sync.header[0]).toBe('customer_code');
    expect(file.header[0]).toBe('ग्राहक कोड');
    expect(new Set(file.header).size).toBe(file.header.length);
    expect(file.rows.filter((r) => r[1] === "'=1+1")).toHaveLength(1);
    // customers without a code come last, each of them once
    expect(file.rows.slice(-5).map((r) => r[0])).toEqual(['', '', '', '', '']);
    expect(file.rows.at(-6)![0]).not.toBe('');

    expect(await messages(id)).toEqual([
      expect.objectContaining({
        templateKey: 'export.ready',
        recipients: [adminId],
        data: { report: made.data.title, jobId: id },
      }),
    ]);
    const log = await audits(id);
    expect(log.map((a) => a.action)).toEqual([
      'report.export_requested',
      'report.export_completed',
      'report.export_downloaded',
      'report.export_downloaded',
    ]);
    expect(log[1]!.metadata).toMatchObject({
      kind: 'list.customers',
      filters: { status: 'ACTIVE' },
      scopeType: 'ORG',
      format: 'CSV',
      rows: file.rows.length,
    });
  });

  it('the scope is what the person may both see and export; a filter outside it gives no name away', async () => {
    const id = await ask({ assignedUserId: adminId }, mgr);
    expect((await get(`/${id}`, mgr).expect(200)).body.data.info).toEqual([
      { label: expect.any(String) as string, value: '–' },
    ]);
    await post(`/${id}/cancel`, {}, mgr).expect(200);
    const all = await ask({}, mgr);
    await runner.drain();
    const [file, sync] = [await fileOf(all, mgr), await direct({}, mgr)];
    expect(file.rows).toEqual(sync.rows);
    expect(file.rows.length).toBeGreaterThanOrEqual(2_100);
    expect(file.rows.length).toBeLessThan(CUSTOMERS);
    expect((await job(all)).scopeType).toBe('REPORTING_SUBTREE');
  });

  it('a customer of the file leaves the scope: download 403, file deleted, "Create it again" has today’s rows', async () => {
    const id = await ask({ customerClass: 'A' }, mgr);
    await runner.drain();
    const before = (await fileOf(id, mgr)).rows.length;
    const one = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'X-00001' } });
    await reassign([one.id], adminId);
    expect((await post(`/${id}/download`, {}, mgr).expect(403)).body.error.code).toBe('EXPORT_SCOPE_CHANGED');
    expect((await get(`/${id}`, mgr).expect(200)).body.data).toMatchObject({
      status: 'EXPIRED',
      reason: 'SCOPE_CHANGED',
    });
    expect((await audits(id, 'denied'))[0]!.metadata).toMatchObject({ at: 'DOWNLOAD', code: 'EXPORT_SCOPE_CHANGED' });
    const again = (await post(`/${id}/repeat`, {}, mgr).expect(202)).body as Body;
    expect(again.data.id).not.toBe(id);
    expect(again.data).toMatchObject({ filters: { customerClass: 'A' }, status: 'QUEUED' });
    expect((await audits(again.data.id, 'requested'))[0]!.metadata).toMatchObject({ repeatOf: id });
    await runner.drain();
    expect((await fileOf(again.data.id, mgr)).rows).toHaveLength(before - 1);
    await reassign([one.id], A.userId);
  });

  it('too many customers for a list of ids: the hash refuses a change of the team, the assignments a moved customer', async () => {
    const make = async () => {
      const id = await ask({}, mgr);
      await another({ EXPORT_JOB_MAX_SUBJECTS: 100 }).drain();
      const s = await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: id } });
      expect(s.customerIds).toEqual([]);
      expect(s.scopeHash).toMatch(/^[0-9a-f]{64}$/);
      await post(`/${id}/download`, {}, mgr).expect(200);
      return id;
    };
    const refused = async (id: string) =>
      expect((await post(`/${id}/download`, {}, mgr).expect(403)).body.error.code).toBe('EXPORT_SCOPE_CHANGED');
    const [one, two] = await h.owner.customer.findMany({
      where: { tenantId: A.tenantId, code: { in: ['X-00010', 'X-00011'] } },
      orderBy: { code: 'asc' },
    });

    const a = await make();
    await reassign([one!.id], mgrId); // still in the team
    await post(`/${a}/download`, {}, mgr).expect(200);
    await reassign([one!.id], adminId);
    await refused(a);
    await reassign([one!.id], A.userId);

    // a transfer with an earlier effective day ends the assignment in the past
    const b = await make();
    const at = new Date(Date.now() - 3_600_000);
    await h.owner.customerAssignment.updateMany({
      where: { customerId: two!.id, validTo: null },
      data: { validTo: at },
    });
    await h.owner.customerAssignment.create({
      data: { tenantId: A.tenantId, customerId: two!.id, userId: adminId, validFrom: at },
    });
    await h.owner.customer.update({ where: { id: two!.id }, data: { assignedUserId: adminId, updatedAt: new Date() } });
    await refused(b);
    await reassign([two!.id], A.userId);

    // somebody new in the team: other people, other hash
    const c = await make();
    const team = await h.owner.nodeUserAssignment.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, treeKey: 'ORG_REPORTING', isPrimary: true },
    });
    const extra = await h.owner.user.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        name: 'New',
        employeeCode: 'EMP-NEW',
        mobile: '9876500099',
        status: 'ACTIVE',
      },
    });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: A.tenantId,
        nodeId: team.nodeId,
        userId: extra.id,
        treeKey: team.treeKey,
        isPrimary: true,
        effectiveFrom: team.effectiveFrom,
      },
    });
    await refused(c);
  });

  it('refused requests: 400 with the field, 403 with its audit row; nothing is stored', async () => {
    const count = () => h.owner.exportJob.count({ where: { tenantId: A.tenantId } });
    const before = await count();
    const bad = async (body: object) =>
      ((await post('', body).expect(400)).body as Body).error.details as { path: string; code?: string }[];
    expect((await bad(customers({}, { format: 'ODS' })))[0]).toMatchObject({ path: 'format' });
    expect((await bad(customers({ page: 2 })))[0]!.path).toContain('filters');
    expect((await bad(customers({ assignedUserId: 'x' })))[0]!.path).toBe('filters.assignedUserId');
    expect((await bad({ source: { list: 'SALARIES' }, format: 'CSV' }))[0]!.path).toBe('source.list');
    expect((await bad({ ...customers(), scope: 'ORG' })).length).toBe(1);

    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'MANAGER' } });
    const keys = async (permissionKeys: string[]) => {
      await h.owner.role.update({ where: { id: role.id }, data: { permissionKeys } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    };
    await keys(role.permissionKeys.filter((k) => k !== 'customer.record.export'));
    expect((await get('/options', mgr).expect(200)).body.data.lists).toEqual([]);
    const r = await post('', customers(), mgr).expect(403);
    expect(r.body.error).toMatchObject({ code: 'FORBIDDEN', details: { missing: ['customer.record.export'] } });
    const denied = (await audits(null, 'denied')).at(-1)!;
    expect(denied).toMatchObject({ actorUserId: mgrId, metadata: { at: 'REQUEST', code: 'FORBIDDEN' } });
    await keys(role.permissionKeys.filter((k) => k !== 'report.export.run'));
    await get('/options', mgr).expect(403);
    await post('', customers(), mgr).expect(403);
    await keys(role.permissionKeys);
    expect(await count()).toBe(before);
  });

  it('own jobs only, web only; the same Idempotency-Key makes one job', async () => {
    const key = randomUUID();
    const first = (await post('', customers({ customerClass: 'B' }), admin, key).expect(202)).body as Body;
    const twice = await post('', customers({ customerClass: 'B' }), admin, key).expect(202);
    expect(twice.body.data.id).toBe(first.data.id);
    const other = await post('', customers({ customerClass: 'A' }), admin, key).expect(409);
    expect(other.body.error.details).toMatchObject({ reason: 'IDEMPOTENCY_KEY_REUSED' });
    for (const s of [mgr, adminB]) {
      await get(`/${first.data.id}`, s).expect(404);
      for (const what of ['cancel', 'download', 'repeat']) await post(`/${first.data.id}/${what}`, {}, s).expect(404);
    }
    await get('', phone).expect(403);
    await post('', customers(), phone).expect(403);
    const off = (await post(`/${first.data.id}/cancel`).expect(200)).body as Body;
    expect(off.data).toMatchObject({ status: 'CANCELLED', reason: 'BY_USER' });
    expect(await messages(first.data.id)).toEqual([]);
    expect((await audits(first.data.id, 'cancelled'))[0]!.metadata).toMatchObject({ reason: 'BY_USER' });
  });

  it('options: limits, formats, rows of the month; without the feature: not available', async () => {
    const o = (await get('/options').expect(200)).body.data as Record<string, unknown>;
    expect(ExportOptions.parse(o)).toEqual(o);
    expect(o).toMatchObject({
      available: true,
      lists: ['CUSTOMERS'],
      formats: [
        { format: 'CSV', maxRows: 2_000_000 },
        { format: 'XLSX', maxRows: 2_000_000 },
        { format: 'PDF', maxRows: 10_000 },
      ],
      syncMaxRows: 10_000,
      maxWaiting: 10,
      keepDays: 7,
    });
    const used = (o.monthlyRows as { used: number }).used;
    expect(used).toBeGreaterThan(0);
    await ask({ customerClass: 'A' });
    expect((await get('/options').expect(200)).body.data.monthlyRows.used).toBeGreaterThan(used);

    const ent = h.app.get(EntitlementService);
    const real = ent.snapshot.bind(ent);
    const off = vi.spyOn(ent, 'snapshot').mockImplementation(async (t) => {
      const s = await real(t);
      const features = { ...s.entitlements.features, data_export: false };
      return { ...s, entitlements: { ...s.entitlements, features } };
    });
    expect((await get('/options').expect(200)).body.data).toMatchObject({ available: false, lists: [] });
    expect((await post('', customers()).expect(403)).body.error.code).toBe('FEATURE_NOT_INCLUDED');
    off.mockRestore();
  });

  it('other roles, deactivation, suspension: the finished files go at once', async () => {
    const ready = async (s: WebSession) => {
      const id = await ask({ customerClass: 'A' }, s);
      await runner.drain();
      expect((await job(id)).status).toBe('READY');
      return id;
    };
    const gone = async (id: string) => {
      const j = await job(id);
      expect(j).toMatchObject({ status: 'EXPIRED', reason: 'ACCESS_LOST' });
      expect((await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: j.fileId! } })).status).toBe('DELETED');
      expect(await h.owner.exportJobSubject.count({ where: { jobId: id } })).toBe(0);
    };
    const mine = await ready(admin);
    const users = `${api}/admin/users/${mgrId}`;
    const version = async () => (await h.owner.user.findUniqueOrThrow({ where: { id: mgrId } })).version;
    const roleIds = new Map(
      (await h.owner.role.findMany({ where: { tenantId: A.tenantId, deletedAt: null } })).map((r) => [r.key, r.id]),
    );
    const roles = async (keys: string[]) =>
      h
        .http()
        .put(`${users}/roles`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ roleIds: keys.map((k) => roleIds.get(k)), version: await version(), reason: 'test' })
        .expect(200);

    const a = await ready(mgr);
    await roles(['MANAGER', 'FIELD_EMPLOYEE']); // nothing lost
    expect((await job(a)).status).toBe('READY');
    await roles(['FIELD_EMPLOYEE']);
    await gone(a);
    await roles(['MANAGER']);

    mgr = await webLogin(h, A.code, '9876543211');
    const b = await ready(mgr);
    await h
      .http()
      .patch(users)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ status: 'INACTIVE', version: await version(), reason: 'left' })
      .expect(200);
    await gone(b);
    expect((await job(mine)).status).toBe('READY');

    const sa = await platformLogin(h);
    await h
      .http()
      .post(`${api}/platform/tenants/${A.tenantId}/status`)
      .set({ ...sa.headers, 'Idempotency-Key': randomUUID() })
      .send({ status: 'SUSPENDED', reason: 'test' })
      .expect(200);
    await gone(mine);
  });
});
