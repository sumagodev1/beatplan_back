import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { CustomerExportSource } from '../../src/customers/customer-export.source.js';
import { FilesService } from '../../src/files/files.service.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { lockExports } from '../../src/insights/exports/export-job.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { ExportSources } from '../../src/insights/exports/source.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { outsideTx } from '../../src/prisma/tx-scope.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  platformLogin,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

/** Findings of the security review of B7b (M1 for two roles, S1 to S4). */
const api = '/api/v1';
const KEYS = ['customer.record.view', 'customer.record.export', 'report.export.run'];
const CUSTOMERS = 2_300; // more than one batch
const OF_TEAM = 2_100;

describeDb('Phase 11 B7b — security review of the customer export', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let runner: ExportRunner;
  let mgrId = '';
  let adminId = '';
  let roleId = '';
  let roleKeys: string[] = [];

  const send = (method: 'post' | 'patch', p: string, body: object = {}, s = admin) =>
    h
      .http()
      [method](`${api}${p}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (p: string, s = mgr) => h.http().get(`${api}${p}`).set(s.headers);
  const request = (search?: string, s = mgr) =>
    send('post', '/reports/exports', { source: { list: 'CUSTOMERS' }, filters: { search }, format: 'CSV' }, s);
  const ask = async (search?: string, s = mgr) => (await request(search, s).expect(202)).body.data.id as string;
  const download = (id: string, s = mgr) => send('post', `/reports/exports/${id}/download`, {}, s);
  const job = (id: string) => h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  const another = (over: Partial<AppConfig>) =>
    new ExportRunner(
      h.app.get(PrismaService),
      h.app.get(ExportSources),
      h.app.get(ExportAccessService),
      h.app.get(FilesService),
      h.app.get(FileStorageAdapter),
      h.app.get(EntitlementService),
      { ...h.app.get<AppConfig>(APP_CONFIG), ...over },
    );
  const codesOf = (text: string) =>
    parseCsv(text.replace(/^\ufeff/, ''), { maxRows: 100_000, lowercaseHeader: false }).rows.map((r) => r[0]!);
  const fileOf = async (id: string) => {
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
    return codesOf((r.body as Buffer).toString('utf8'));
  };
  const bump = () => h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
  const role = async (data: { permissionKeys?: string[]; dataScope?: 'ORG' | 'REPORTING_SUBTREE' }) => {
    await h.owner.role.update({ where: { id: roleId }, data });
    await bump();
  };
  const newRole = async (
    key: string,
    permissionKeys: string[],
    dataScope: 'REPORTING_SUBTREE' | 'TERRITORY_SUBTREE',
  ) => {
    const channel = { calculatedChannel: 'BOTH', confirmedChannel: 'BOTH' } as const;
    const r = await h.owner.role.create({
      data: { tenantId: A.tenantId, key, name: key, status: 'ACTIVE', permissionKeys, dataScope, ...channel },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: mgrId, roleId: r.id } });
    await bump();
    return r;
  };
  const person = async (code: string, mobile: string) => {
    const { tenantId } = A;
    const team = await h.owner.nodeUserAssignment.findFirstOrThrow({
      where: { tenantId, userId: A.userId, treeKey: 'ORG_REPORTING', isPrimary: true },
    });
    const u = await h.owner.user.create({
      data: { tenantId, name: `P ${code}`, employeeCode: code, mobile, status: 'ACTIVE' },
    });
    const { nodeId, treeKey, effectiveFrom } = team;
    await h.owner.nodeUserAssignment.create({
      data: { tenantId, nodeId, userId: u.id, treeKey, isPrimary: true, effectiveFrom },
    });
    return u.id;
  };
  const customer = async (code: string, assignedUserId: string | null) => {
    const id = randomUUID();
    await h.owner.customer.create({
      data: { id, tenantId: A.tenantId, code, name: `Name ${code}`, status: 'ACTIVE', assignedUserId },
    });
    return id;
  };
  /** Until somebody waits for the lock (advisory) or for a row. */
  const waiting = async (kind: 'advisory' | 'transactionid') => {
    for (let i = 0; i < 200; i++) {
      const [r] = await h.owner.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE a.datname = current_database() AND NOT l.granted AND l.locktype = ${kind}`;
      if (r!.n) return;
      await new Promise((ok) => setTimeout(ok, 25));
    }
    throw new Error(`nobody waits (${kind})`);
  };
  const back = async () => {
    await h.owner.user.update({ where: { id: mgrId }, data: { status: 'ACTIVE' } });
    await h.owner.userRole.deleteMany({ where: { userId: mgrId } });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: mgrId, roleId } });
    await bump();
    mgr = await webLogin(h, A.code, '9876543211');
  };

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-review-')),
    });
    A = await seedTestTenant(h, 'RVA');
    const { tenantId } = A;
    await grantToRole(h, tenantId, 'MANAGER', KEYS);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId, mobile: '9876543211' } })).id;
    adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId, email: A.adminEmail } })).id;
    const r = await h.owner.role.findFirstOrThrow({ where: { tenantId, key: 'MANAGER' } });
    roleId = r.id;
    roleKeys = r.permissionKeys;
    runner = h.app.get(ExportRunner);
    const rows = Array.from({ length: CUSTOMERS }, (_, i) => ({
      id: randomUUID(),
      tenantId,
      code: `X-${String(i).padStart(5, '0')}`,
      name: `Customer ${i}`,
      status: 'ACTIVE',
      assignedUserId: i < OF_TEAM ? A.userId : adminId,
    }));
    await h.owner.customer.createMany({ data: rows });
    const validFrom = new Date(Date.now() - 5 * 86_400_000);
    await h.owner.customerAssignment.createMany({
      data: rows.map((x) => ({ tenantId, customerId: x.id, userId: x.assignedUserId, validFrom })),
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h.owner.exportJob.updateMany({
      where: { status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'CANCELLED', leaseUntil: null },
    });
    await role({ permissionKeys: roleKeys, dataScope: 'REPORTING_SUBTREE' });
  });
  afterAll(async () => h?.close());

  for (const both of [false, true])
    it(`view by territory, export by reporting line${both ? ' (with a second view)' : ''}: nobody the list does not show`, async () => {
      const code = `HIDDEN-${both}`;
      const id = await customer(code, await person(`E1-${both}`, both ? '9876511104' : '9876511101'));
      const view = await newRole(`VIEW_${both}`, ['customer.record.view'], 'TERRITORY_SUBTREE');
      if (!both) await role({ permissionKeys: roleKeys.filter((k) => k !== 'customer.record.view') });
      try {
        expect((await get(`/admin/customers?search=${code}`).expect(200)).body.pagination.total).toBe(0);
        await get(`/admin/customers/${id}`).expect(404);
        const direct = await get(`/admin/customers/export?search=${code}`).buffer(true).expect(200);
        expect(codesOf(direct.text)).toEqual([]);
        const file = await ask(code);
        await runner.drain();
        expect(await fileOf(file)).toEqual([]);
      } finally {
        await h.owner.userRole.deleteMany({ where: { roleId: view.id } });
        await bump();
      }
    });

  for (const max of [1, 100_000])
    it(`a wider scope only while the second batch is read (up to ${max} ids stored): nothing of it is handed out`, async () => {
      const src = h.app.get(CustomerExportSource);
      const real = src.batch.bind(src);
      let n = 0;
      const id = await ask();
      vi.spyOn(src, 'batch').mockImplementation(async (tx, o) => {
        const r = await real(tx, o);
        n++;
        if (n === 1) await role({ dataScope: 'ORG' });
        if (n === 2) await role({ dataScope: 'REPORTING_SUBTREE' });
        return r;
      });
      const other = another({ EXPORT_JOB_MAX_SUBJECTS: max });
      await other.drain();
      expect(n).toBeGreaterThan(2); // made again
      const j = await job(id);
      expect(j).toMatchObject({ status: 'READY', attempt: 2 });
      const codes = await fileOf(id);
      expect(codes.filter((c) => /^X-/.test(c))).toHaveLength(OF_TEAM);
    });

  // after the one above: a file with a hash is refused for a hand-over up to a minute before it was started, too
  it('file with a hash: a customer handed over with a day before the assignment began → refused', async () => {
    const to = await person('E2', '9876511102');
    const id = await customer('MOVED', null);
    const give = { customerIds: [id], assignedUserId: to, reason: 'test' };
    await send('post', '/admin/customers/reassign', give).expect(200);
    const all = await ask();
    await another({ EXPORT_JOB_MAX_SUBJECTS: 1 }).drain();
    const s = await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: all } });
    expect(s.scopeHash).toMatch(/^[0-9a-f]{64}$/);
    await download(all).expect(200);
    // the assignment is older than the clock margin of the check, as when the export starts minutes later
    const early = new Date(Date.now() - 10 * 60_000);
    await h.owner.customerAssignment.updateMany({
      where: { customerId: id },
      data: { validFrom: early, createdAt: early },
    });
    await send('post', `/admin/employees/${to}/transfer`, {
      effectiveFrom: new Date(Date.now() - 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 10),
      reassignments: [{ group: 'customers', mode: 'REASSIGN', toUserId: adminId }],
      reason: 'handover',
    }).expect(200);
    await get(`/admin/customers/${id}`).expect(404);
    await download(all).expect(403);
  });

  it('role taken away by "deactivate and reassign": the finished file goes at once', async () => {
    await h.owner.userRole.deleteMany({ where: { userId: mgrId } });
    const own = await newRole('EXPORTER', roleKeys, 'REPORTING_SUBTREE');
    try {
      const id = await ask('X-0000');
      await runner.drain();
      expect((await job(id)).status).toBe('READY');
      const target = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
      const change = { reason: 'test', version: own.version, reassignToRoleId: target.id };
      await send('post', `/admin/roles/${own.id}/deactivate`, change).expect(200);
      expect(await job(id)).toMatchObject({ status: 'EXPIRED', reason: 'ACCESS_LOST' });
    } finally {
      await back();
    }
  });

  it('role of several people deactivated: one look at the files of all, only the refused ones go', async () => {
    const { tenantId } = A;
    await h.owner.userRole.deleteMany({ where: { userId: mgrId } });
    const own = await newRole('EXPORTER_ALL', roleKeys, 'REPORTING_SUBTREE');
    const looks = vi.spyOn(h.app.get(ExportAccessService), 'dropRefused');
    try {
      const mine = await ask('X-0000');
      await runner.drain();
      const { kind, format, locale, source, definition, expiresAt, fileId } = await job(mine);
      const {
        id: _file,
        exif: _exif,
        storageKey,
        ...file
      } = await h.owner.fileMetadata.findUniqueOrThrow({
        where: { id: fileId! },
      });
      /** The same export of somebody else, with a file of its own */
      const copy = async (createdBy: string) => {
        const own = await h.owner.fileMetadata.create({
          data: { ...file, id: randomUUID(), ownerUserId: createdBy, storageKey: `${storageKey}-${createdBy}` },
        });
        const what = { kind, format, locale, status: 'READY' as const, source: source!, definition: definition! };
        return h.owner.exportJob.create({ data: { tenantId, ...what, expiresAt, fileId: own.id, createdBy } });
      };
      const lost = await person('E3', '9876511103');
      const keeps = await person('E4', '9876511106');
      const without = await person('E5', '9876511105');
      const roles = [lost, keeps, without].map((userId) => ({ tenantId, userId, roleId: own.id }));
      await h.owner.userRole.createMany({ data: [...roles, { tenantId, userId: keeps, roleId }] });
      await bump();
      const [ofLost, ofKeeps] = [await copy(lost), await copy(keeps)];
      const target = await h.owner.role.findFirstOrThrow({ where: { tenantId, key: 'FIELD_EMPLOYEE' } });
      const change = { reason: 'test', version: own.version, reassignToRoleId: target.id };
      await send('post', `/admin/roles/${own.id}/deactivate`, change).expect(200);
      for (const id of [mine, ofLost.id])
        expect(await job(id)).toMatchObject({ status: 'EXPIRED', reason: 'ACCESS_LOST' });
      expect((await job(ofKeeps.id)).status).toBe('READY');
      expect(looks).toHaveBeenCalledTimes(1);
      expect([...looks.mock.calls[0]![2]].sort()).toEqual([mgrId, lost, keeps, without].sort());
    } finally {
      looks.mockRestore();
      await back();
    }
  });

  describe('the person or the organization goes in the moment the file is finished', () => {
    const leave = async () => {
      const { version } = await h.owner.user.findUniqueOrThrow({ where: { id: mgrId } });
      return send('patch', `/admin/users/${mgrId}`, { status: 'INACTIVE', version, reason: 'left' });
    };
    const suspend = async () => {
      const platform = await platformLogin(h);
      return send('post', `/platform/tenants/${A.tenantId}/status`, { status: 'SUSPENDED', reason: 'test' }, platform);
    };

    for (const [what, change] of [
      ['deactivated', leave],
      ['suspended', suspend],
    ] as const)
      it(`${what} after the last check: waits for the file and drops it`, async () => {
        const id = await ask('X-0000');
        const src = h.app.get(ExportSources);
        const real = src.closed.bind(src);
        let answer: Promise<{ status: number }> | undefined;
        vi.spyOn(src, 'closed').mockImplementation(async (tx, j) => {
          await real(tx, j);
          answer = outsideTx(() => change().then((r) => r));
          await waiting('advisory');
        });
        try {
          await runner.drain();
          expect((await answer!).status).toBe(200);
          expect(await job(id)).toMatchObject({ status: 'EXPIRED', reason: 'ACCESS_LOST' });
        } finally {
          await h.owner.tenant.update({ where: { id: A.tenantId }, data: { status: 'ACTIVE' } });
          await back();
        }
      });

    it('deactivated before it: the runner waits, reads the person again and makes no file', async () => {
      const id = await ask('X-0000');
      const storage = h.app.get(FileStorageAdapter);
      const real = storage.putFile.bind(storage);
      let held: Promise<unknown> | undefined;
      vi.spyOn(storage, 'putFile').mockImplementation(async (...a) => {
        await real(...a);
        let has!: () => void;
        const locked = new Promise<void>((ok) => (has = ok));
        held = h.owner.$transaction(async (tx) => {
          await tx.user.update({ where: { id: mgrId }, data: { status: 'INACTIVE' } });
          await lockExports(tx, A.tenantId);
          has();
          await waiting('advisory');
        });
        await locked;
      });
      try {
        await runner.drain();
        await held;
        expect(await job(id)).toMatchObject({ status: 'CANCELLED', reason: 'ACCESS_LOST', fileId: null });
      } finally {
        await back();
      }
    });

    it('a request at the same time: the two do not wait for each other', async () => {
      let answer: Promise<{ status: number }> | undefined;
      await h.owner.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${mgrId}::uuid FOR UPDATE`;
        answer = request('X-0000').then((r) => r);
        await waiting('transactionid');
        await lockExports(tx, A.tenantId);
      });
      expect((await answer!).status).toBe(202);
    });
  });
});
