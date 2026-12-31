import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { ExportJob } from '../../src/contracts/insights.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { D } from '../fixtures/figure-org.js';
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

const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const STANDARD = ['portal.org.access', 'report.standard.view'];

/**
 * Standard reports as files of the export center (PHASE11_CONTRACT §6, B7b): the rows and their order are those of the
 * screen, the rights are checked when the file is asked for, before every batch and at the download, location data is
 * logged before it goes into the file, and the totals stand at the end of the file.
 */
describeDb('Phase 11 B7b — review of f8a7fb3 (a24b): filters with a name, columns closed, customers of a team', () => {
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
    org = await rptFix(h, 'RVB');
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
    const cust = [...STANDARD, 'customer.record.view', 'customer.record.export', 'report.export.run'];
    viewers.two = {
      name: 'Rev two',
      mobile: '9000007961',
      places: [],
      grants: [
        { scope: 'ORG', keys: cust },
        { scope: 'ORG', keys: ['visit.record.view'] },
      ],
    } as never;
    viewers.two2 = {
      name: 'Rev two2',
      mobile: '9000007962',
      places: [],
      grants: [
        { scope: 'ORG', keys: cust },
        { scope: 'ORG', keys: ['visit.record.view'] },
      ],
    } as never;
    // customers of the whole organization; visit columns only for the reporting line
    viewers.cols = {
      name: 'Rev cols',
      mobile: '9000007964',
      places: [['ORG_REPORTING', org.n.RX1!]],
      grants: [
        { scope: 'ORG', keys: cust },
        { scope: sub, keys: ['visit.record.view'] },
      ],
    } as never;
    // a team lead: rows and columns of the own team
    viewers.lead = {
      name: 'Rev lead',
      mobile: '9000007965',
      places: [['ORG_REPORTING', org.n.RX1!]],
      grants: [
        {
          scope: sub,
          keys: [...cust, 'visit.record.view', 'att.record.view', 'gps.timeline.view', 'task.record.view'],
        },
      ],
    } as never;
    viewers.team = {
      name: 'Rev team',
      mobile: '9000007963',
      places: [['ORG_REPORTING', org.n.RX1!]],
      grants: [{ scope: sub, keys: [...cust, 'visit.record.view'] }],
    } as never;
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

  const raw = async (who: string, code: string, body: object) => {
    const r = await post(who, '/reports/exports', { source: { report: code }, ...body, format: 'CSV', locale: 'en' });
    if (r.status === 202) ExportJob.parse(r.body.data);
    return { status: r.status, error: r.body.error, id: r.body.data?.id as string, info: r.body.data?.info };
  };
  const drain = async (who: string, id: string) => {
    await runner().drain();
    const j = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
    const sub = await h.owner.exportJobSubject.findUnique({ where: { jobId: id } });
    return {
      status: j.status,
      reason: j.reason,
      rows: j.rowCount,
      people: sub?.userIds.length,
      customers: sub?.customerIds.length,
    };
  };
  const load = async (who: string, id: string) => {
    const r = await post(who, `/reports/exports/${id}/download`);
    return { status: r.status, code: r.body.error?.code };
  };

  const shop = async (name: string, who: string) => {
    const tenantId = org.f.tenantId;
    const c = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId,
        code: `RV-${name}`,
        name,
        phone: '9000000001',
        assignedUserId: org.p[who]!,
        createdAt: D('2026-11-01'),
      },
    });
    await h.owner.customerAssignment.create({
      data: { tenantId, customerId: c.id, userId: org.p[who]!, validFrom: D('2026-11-01') },
    });
    return c.id;
  };

  it('every common filter with a name is named in the file: reporting line, employee, customer, team', async () => {
    const f = { period: WEEK };
    const team = await h.owner.team.create({ data: { tenantId: org.f.tenantId, code: 'RVT', name: 'Rev team' } });
    // a team is offered while someone of it is in the scope
    await h.owner.teamMembership.create({
      data: { tenantId: org.f.tenantId, teamId: team.id, userId: org.p.P1!, effectiveFrom: D('2026-11-01') },
    });
    const p1 = await h.owner.user.findUniqueOrThrow({ where: { id: org.p.P1! } });
    const shop = await h.owner.customer.findUniqueOrThrow({ where: { id: org.shop } });
    const node = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: org.n.RX! } });
    const cases: [string, object, string, string][] = [
      ['RPT-01', { nodeId: org.n.RX }, 'Reporting line', node.name],
      ['RPT-01', { userId: org.p.P1 }, 'Employee', p1.name],
      // the organization's own word for a customer
      ['RPT-12', { customerId: org.shop }, 'Outlet', shop.name],
      ['RPT-01', { teamId: team.id }, 'Team', 'Rev team'],
    ];
    for (const [code, filter, label, name] of cases) {
      const r = await raw('admin', code, { filters: { ...f, ...filter } });
      expect(r.status, `${code} ${JSON.stringify(filter)} ${JSON.stringify(r.error)}`).toBe(202);
      expect(r.info).toContainEqual({ label, value: name });
      expect((await drain('admin', r.id)).status).toBe('READY');
    }
  });

  const columns = ['customer', 'last_before', 'interval', 'visits', 'due', 'last_visit', 'covered', 'coverage'];
  const drop = async (who: string) => {
    const role = await h.owner.role.findFirstOrThrow({
      where: {
        tenantId: org.f.tenantId,
        permissionKeys: { equals: ['visit.record.view'] },
        id: { in: (await h.owner.userRole.findMany({ where: { userId: ids[who] } })).map((r) => r.roleId) },
      },
    });
    await h.owner.userRole.deleteMany({ where: { userId: ids[who], roleId: role.id } });
    await bump();
  };

  it('a key of columns is lost while the job waits', async () => {
    const body = { filters: { period: WEEK }, columns };
    const a = await raw('two', 'RPT-10', body);
    expect(a.status).toBe(202);
    const whole = await raw('two', 'RPT-10', body);
    await runner().drain();
    const w = await csv('two', whole.id);
    const late = await raw('two', 'RPT-10', body);
    await drop('two');
    // the columns of the file are those of the request: one of them closed, the job ends, nothing under a wrong heading
    const j = await drain('two', late.id);
    expect(j).toMatchObject({ status: 'CANCELLED', reason: 'ACCESS_LOST' });
    expect(w.header.length).toBe(columns.length);
    // a finished file with the closed columns is not given out any more
    expect((await load('two', whole.id)).status).toBe(403);
  });

  it('a role change drops a finished file whose columns were closed', async () => {
    const body = { filters: { period: WEEK }, columns };
    const made = await raw('two2', 'RPT-10', body);
    expect((await drain('two2', made.id)).status).toBe('READY');
    await drop('two2');
    await h.app
      .get(PrismaService)
      .withTenant(org.f.tenantId, (tx) => h.app.get(ExportAccessService).dropRefused(tx, org.f.tenantId, [ids.two2!]));
    const j = await h.owner.exportJob.findUniqueOrThrow({ where: { id: made.id } });
    expect(j.status).not.toBe('READY');
  });

  it('a column narrower than the rows: a record of the file it was open for and is not any more is refused', async () => {
    // a customer of the reporting line: the visit columns are open for it
    const own = await shop('CL1', 'P1');
    const body = { filters: { period: WEEK }, columns };
    const made = await raw('cols', 'RPT-10', body);
    expect((await drain('cols', made.id)).status).toBe('READY');
    expect((await load('cols', made.id)).status).toBe(200);
    // the file says which of its customers the visit columns were open for: bit 1, the second opening
    const kept = await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: made.id } });
    expect(kept.openBits).toHaveLength(kept.customerIds.length);
    expect(kept.openBits[kept.customerIds.indexOf(own)]).toBe(3);
    const openings = (
      (await h.owner.exportJob.findUniqueOrThrow({ where: { id: made.id } })).definition as {
        definition: { openings: string[][] };
      }
    ).definition.openings;
    expect(openings).toHaveLength(2);
    expect(openings[1]).toContain('visits');
    // the person moves to the other line: the customers stay open (whole organization), the visit columns do not
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: ids.cols!, effectiveTo: null },
      data: { effectiveTo: D('2026-12-29') },
    });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: org.f.tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId: org.n.RX2!,
        userId: ids.cols!,
        isPrimary: true,
        effectiveFrom: D('2026-12-30'),
      },
    });
    await bump();
    expect((await load('cols', made.id)).status).toBe(403);
  });

  it('customers of a team: handed over after and before the file', async () => {
    const o = h.owner;
    const tenantId = org.f.tenantId;
    const shop = async (name: string, was: string, now = was) => {
      const c = await o.customer.create({
        data: {
          id: randomUUID(),
          tenantId,
          code: `RV-${name}`,
          name,
          phone: '9000000001',
          assignedUserId: org.p[now]!,
          createdAt: D('2026-11-01'),
        },
      });
      await o.customerAssignment.create({
        data: {
          tenantId,
          customerId: c.id,
          userId: org.p[was]!,
          validFrom: D('2026-11-01'),
          validTo: was === now ? null : D('2026-12-28'),
          createdAt: D('2026-11-01'),
        },
      });
      if (was !== now)
        await o.customerAssignment.create({
          data: {
            tenantId,
            customerId: c.id,
            userId: org.p[now]!,
            validFrom: D('2026-12-28'),
            createdAt: D('2026-12-28'),
          },
        });
      return c.id;
    };
    const k1 = await shop('K1', 'P1');
    await shop('K3', 'P2');
    const body = { filters: { period: WEEK }, columns: ['customer', 'assigned', 'phone', 'due'] };
    const a = await raw('team', 'RPT-10', body);
    expect((await drain('team', a.id)).status).toBe('READY');
    await o.customer.update({ where: { id: k1 }, data: { assignedUserId: org.p.P3! } });
    await o.customerAssignment.updateMany({ where: { customerId: k1 }, data: { validTo: D('2026-12-29') } });
    await o.customerAssignment.create({
      data: { tenantId, customerId: k1, userId: org.p.P3!, validFrom: D('2026-12-29') },
    });
    const d = await load('team', a.id);
    // the file names its customers, not the people of their last day
    const stored = await h.owner.exportJobSubject.findUnique({ where: { jobId: a.id } });
    expect(stored?.userIds ?? []).toEqual([]);
    await shop('K2', 'P3', 'P1');
    const b = await raw('team', 'RPT-10', body);
    const jb = await drain('team', b.id);
    expect(d.status).toBe(403);
    expect(jb.status).toBe('READY');
    expect((await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: b.id } })).customerIds).toContain(
      (await h.owner.customer.findFirstOrThrow({ where: { tenantId, code: 'RV-K2' } })).id,
    );
  });

  // ───────────────────────── review of 0c436cb: refused when something is lost, never when something is added

  it('RPT-10 of a team lead: a new customer in the team changes nothing, before or after the file', async () => {
    await shop('N0', 'P1');
    const body = { filters: { period: WEEK } };
    const a = await raw('lead', 'RPT-10', body);
    expect((await drain('lead', a.id)).status).toBe('READY');
    await shop('N1', 'P1');
    expect((await load('lead', a.id)).status).toBe(200);
    const b = await raw('lead', 'RPT-10', body);
    await shop('N2', 'P1');
    expect((await drain('lead', b.id)).status).toBe('READY');
    expect((await load('lead', b.id)).status).toBe(200);
  });

  it('RPT-10 of a team lead: a new customer and a lost one at the same time is refused', async () => {
    const lost = await shop('L0', 'P1');
    const body = { filters: { period: WEEK } };
    const a = await raw('lead', 'RPT-10', body);
    expect((await drain('lead', a.id)).status).toBe('READY');
    await shop('L1', 'P1');
    const o = h.owner;
    await o.customer.update({ where: { id: lost }, data: { assignedUserId: org.p.P3! } });
    await o.customerAssignment.updateMany({ where: { customerId: lost }, data: { validTo: D('2026-12-29') } });
    await o.customerAssignment.create({
      data: { tenantId: org.f.tenantId, customerId: lost, userId: org.p.P3!, validFrom: D('2026-12-29') },
    });
    expect((await load('lead', a.id)).status).toBe(403);
  });

  it('RPT-13 of a team lead: a person behind its groups who left the team is refused', async () => {
    const c = await raw('lead', 'RPT-13', { filters: { period: WEEK } });
    expect((await drain('lead', c.id)).status).toBe('READY');
    const stored = await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: c.id } });
    expect(stored.userIds.length).toBeGreaterThan(0);
    const who = stored.userIds[0]!;
    const was = await h.owner.nodeUserAssignment.findMany({ where: { userId: who, treeKey: 'ORG_REPORTING' } });
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: who, treeKey: 'ORG_REPORTING' },
      data: { nodeId: org.n.RX2! },
    });
    await bump();
    const d = await load('lead', c.id);
    for (const w of was) await h.owner.nodeUserAssignment.update({ where: { id: w.id }, data: { nodeId: w.nodeId } });
    await bump();
    expect(d.status).toBe(403);
  });

  it('RPT-05 with distance of a team lead: somebody joins the team, before or after the file', async () => {
    const body = { filters: { period: WEEK }, columns: ['day', 'person', 'distance'] };
    const a = await raw('lead', 'RPT-05', body);
    expect((await drain('lead', a.id)).status).toBe('READY');
    const p = await raw('lead', 'RPT-01', { filters: { period: WEEK } });
    expect((await drain('lead', p.id)).status).toBe('READY');
    const b = await raw('lead', 'RPT-05', body);
    await org.person('Newbie', 'RX1');
    await bump();
    expect((await load('lead', a.id)).status).toBe(200);
    expect((await load('lead', p.id)).status).toBe(200);
    expect((await drain('lead', b.id)).status).toBe('READY');
  });

  it('a beat filter is named in the file', async () => {
    const tenantId = org.f.tenantId;
    const beat = await h.owner.beat.create({ data: { tenantId, code: 'RVB', name: 'Rev beat' } });
    await h.owner.beatCustomer.create({ data: { tenantId, beatId: beat.id, customerId: org.shop, sequence: 1 } });
    const r = await raw('admin', 'RPT-10', { filters: { period: WEEK, beatId: beat.id } });
    expect(r.status, JSON.stringify(r.error)).toBe(202);
    expect(r.info).toContainEqual({ label: expect.any(String), value: 'Rev beat' });
    expect((await drain('admin', r.id)).status).toBe('READY');
  });
});
