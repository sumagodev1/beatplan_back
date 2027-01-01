import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { RequestContext } from '../../src/common/context/request-context.js';
import { FilesService } from '../../src/files/files.service.js';
import { expireExports } from '../../src/insights/exports/export-job.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixViewer, FIX, grantFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const KINDS = {
  attendance: { path: '/admin/attendance/exports', key: 'att.record.view', module: 'attendance' },
  expenses: { path: '/admin/expense-exports', key: 'exp.claim.export', module: 'expenses' },
} as const;
type Kind = keyof typeof KINDS;
const KEYS = ['portal.org.access', 'att.record.view', 'exp.claim.export'];

/**
 * P11-B215: the CSV of the attendance and of the claims follows the rule of the files of the export center (§6.6): at
 * every download the right, the modules and the scope of now. One and Two work in East; each test makes its own file.
 */
describeDb('Phase 11 — the CSV files of attendance and claims at the download', () => {
  let h: Harness;
  let org: FigureOrg;
  let approved: string;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    h = await createHarness();
    org = await figureOrg(h, 'CSVF');
    const { tenantId } = org;
    await org.node('East', 'Root');
    await org.node('West', 'Root');
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'expense_claim', isPublished: true },
    });
    approved = (wf.definition as { transitions: { action: string; to: string }[] }).transitions.find(
      (t) => t.action === 'approve',
    )!.to;
    for (const name of ['One', 'Two']) {
      await org.person(name, 'East');
      const userId = org.p[name]!;
      await grantFix(h, org.f, userId, [{ scope: 'OWN', keys: ['portal.mobile.access', 'att.record.mark'] }]);
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId,
          userId,
          date: D(FIX.from),
          statusCode: 'PRESENT',
          statusCodes: ['PRESENT'],
          source: 'SYNC',
        },
      });
      const claim = await h.owner.expenseClaim.create({
        data: {
          ...{ tenantId, userId, number: `C-${name}`, periodFrom: D(FIX.from), periodTo: D(FIX.from) },
          ...{ status: approved, workflowVersion: wf.version, currency: 'INR', totalAmount: 100 },
        },
      });
      await h.owner.expenseItem.create({
        data: { tenantId, claimId: claim.id, typeCode: 'TRAVEL', date: D(FIX.from), amount: 100 },
      });
    }
    for (const [i, [name, scope]] of (
      [
        ['lead', 'REPORTING_SUBTREE'],
        ['all', 'ORG'],
      ] as const
    ).entries())
      ids[name] = await addFixViewer(h, org.f, {
        name: `Csv ${name}`,
        mobile: `900000787${i}`,
        places: [['ORG_REPORTING', org.n.East!]],
        grants: [{ scope, keys: KEYS }],
      });
    await org.start();
    for (const [i, name] of ['lead', 'all'].entries())
      s[name] = await webLogin(h, org.f.T.code, `900000787${i}`, DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const post = (who: string, path: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${path}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const make = async (who: string, kind: Kind) => {
    const range = { from: FIX.from, to: FIX.to };
    const body =
      kind === 'expenses' ? { ...range, status: approved, profile: 'ACCOUNTING', includeExported: true } : range;
    const r = await post(who, KINDS[kind].path, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const made = r.body.data as { id: string; fileId: string; rowCount: number; exportJobId?: string };
    expect(made.rowCount).toBeGreaterThanOrEqual(2);
    return { fileId: made.fileId, jobId: made.exportJobId ?? made.id };
  };
  const fetch = async (who: string, fileId: string) => {
    const r = await post(who, `/files/${fileId}/presign-download`);
    return r.status === 200 ? 200 : `${r.status} ${(r.body as { error: { code: string } }).error.code}`;
  };
  const LOST = '403 EXPORT_SCOPE_CHANGED';
  /** Refused, and gone for good: also when the access comes back */
  const gone = async (who: string, fileId: string) => {
    expect(await fetch(who, fileId)).toBe(LOST);
    expect(await fetch(who, fileId)).toBe('404 NOT_FOUND');
    expect((await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: fileId } })).status).toBe('DELETED');
    const denied = { action: 'file.download_denied', entityId: fileId };
    expect(await h.owner.auditLog.count({ where: denied })).toBe(1);
  };
  const bump = (what: 'authzVersion' | 'entitlementVersion') =>
    h.owner.tenant.update({ where: { id: org.tenantId }, data: { [what]: { increment: 1 } } });
  const keysOf = async (who: string, permissionKeys: string[]) => {
    const { roleId } = await h.owner.userRole.findFirstOrThrow({ where: { userId: ids[who]! } });
    await h.owner.role.update({ where: { id: roleId }, data: { permissionKeys } });
    await bump('authzVersion');
  };
  const placeOfTwo = (node: string) =>
    h.owner.nodeUserAssignment.updateMany({ where: { userId: org.p.Two! }, data: { nodeId: org.n[node]! } });

  describe.each(['attendance', 'expenses'] as const)('%s', (kind) => {
    it('whoever still has the right keeps the file, also for a second download', async () => {
      for (const who of ['lead', 'all']) {
        const { fileId } = await make(who, kind);
        expect([await fetch(who, fileId), await fetch(who, fileId)], who).toEqual([200, 200]);
        // nobody else gets it, and that does not take it away
        expect(await fetch(who === 'lead' ? 'all' : 'lead', fileId)).toBe('404 NOT_FOUND');
        expect(await fetch(who, fileId)).toBe(200);
      }
    });

    it('a person of the file left the area: refused and deleted; with the whole organization it stays', async () => {
      const [lead, all] = [await make('lead', kind), await make('all', kind)];
      await placeOfTwo('West');
      try {
        await gone('lead', lead.fileId);
        expect(await fetch('all', all.fileId)).toBe(200);
      } finally {
        await placeOfTwo('East');
      }
      expect(await fetch('lead', lead.fileId)).toBe('404 NOT_FOUND');
      expect(await fetch('lead', (await make('lead', kind)).fileId)).toBe(200);
    });

    it('the key was taken away: refused and deleted, for the whole organization too', async () => {
      for (const who of ['lead', 'all']) {
        const { fileId } = await make(who, kind);
        await keysOf(
          who,
          KEYS.filter((k) => k !== KINDS[kind].key),
        );
        try {
          await gone(who, fileId);
        } finally {
          await keysOf(who, KEYS);
        }
      }
    });

    it('the module or the exports switched off: refused', async () => {
      const { tenantId } = org;
      for (const featureKey of [KINDS[kind].module, 'data_export']) {
        const { fileId } = await make('all', kind);
        await h.owner.tenantEntitlementOverride.create({
          data: { tenantId, featureKey, enabled: false, reason: 'test' },
        });
        await bump('entitlementVersion');
        try {
          await gone('all', fileId);
        } finally {
          await h.owner.tenantEntitlementOverride.deleteMany({ where: { tenantId, featureKey } });
          await bump('entitlementVersion');
        }
      }
    });

    it('a suspended organization gets no file, and keeps it for afterwards', async () => {
      const { fileId } = await make('all', kind);
      const { status } = await h.owner.tenant.findUniqueOrThrow({ where: { id: org.tenantId } });
      await h.owner.tenant.update({ where: { id: org.tenantId }, data: { status: 'SUSPENDED' } });
      try {
        expect(await fetch('all', fileId)).toBe('403 TENANT_SUSPENDED');
      } finally {
        await h.owner.tenant.update({ where: { id: org.tenantId }, data: { status } });
      }
      expect(await fetch('all', fileId)).toBe(200);
    });

    it('not on the phone: refused without deleting the file', async () => {
      const { fileId } = await make('all', kind);
      const auth = { tenantId: org.tenantId, tenantCode: org.f.T.code, userId: ids.all!, sessionId: randomUUID() };
      const phone = RequestContext.run({ requestId: 'test', ...auth, channel: 'MOBILE' }, () =>
        h.app.get(FilesService).presignDownload(auth, fileId),
      );
      await expect(phone).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
      expect(await fetch('all', fileId)).toBe(200);
    });
  });

  it('attendance: a file from before the upgrade has no list of its people: only for the whole organization', async () => {
    const [lead, all] = [await make('lead', 'attendance'), await make('all', 'attendance')];
    await h.owner.exportJobSubject.deleteMany({ where: { jobId: { in: [lead.jobId, all.jobId] } } });
    expect(await fetch('all', all.fileId)).toBe(200);
    await gone('lead', lead.fileId);
  });

  it('the list of the people goes with the file', async () => {
    const { fileId, jobId } = await make('lead', 'attendance');
    const list = () => h.owner.exportJobSubject.findUnique({ where: { jobId } });
    const clean = () =>
      h.app.get(PrismaService).withTenant(org.tenantId, (tx) => expireExports(tx, org.tenantId, new Date()));
    expect((await list())!.userIds.sort()).toEqual([org.p.One!, org.p.Two!].sort());
    await clean();
    expect(await list()).not.toBeNull();
    await h.owner.fileMetadata.update({ where: { id: fileId }, data: { status: 'DELETED' } });
    await clean();
    expect(await list()).toBeNull();
  });
});
