import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { ExportOptions } from '../../src/contracts/insights.js';
import type { DataScope } from '../../src/generated/prisma/client.js';
import { narrowerLine } from '../../src/insights/exports/narrower.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import {
  createHarness,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * P11-C84 for the customer source of the export center (PHASE11_CONTRACT §6.1, §6.9): a customer is in the file only
 * when the scope of each of the three keys covers them — `customer.record.view`, `customer.record.export` and
 * `report.export.run`. The direct route `GET /admin/customers/export` stays as it was: view ∩ export, no third key. When
 * the file can hold fewer customers than the list on the screen, the options and the job say so in a fixed sentence.
 */
const api = '/api/v1';
type Three = [view: DataScope, exp: DataScope, run: DataScope];

describeDb('Phase 11 B7b — customer files of the export center need the scope of all three keys', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let me: WebSession;
  let meId = '';
  const roles = { view: '', exp: '', run: '' };
  /** What the direct route gives with one scope for every key */
  const alone = new Map<DataScope, string[]>();

  const bump = () => h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
  const set = async ([view, exp, run]: Three) => {
    for (const [id, dataScope] of [
      [roles.view, view],
      [roles.exp, exp],
      [roles.run, run],
    ] as const)
      await h.owner.role.update({ where: { id }, data: { dataScope } });
    await bump();
  };
  const holdsRun = async (yes: boolean) => {
    await h.owner.userRole.deleteMany({ where: { userId: meId, roleId: roles.run } });
    if (yes) await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: meId, roleId: roles.run } });
    await bump();
  };
  const get = (p: string) => h.http().get(`${api}${p}`).set(me.headers);
  const post = (p: string, body: object = {}) =>
    h
      .http()
      .post(`${api}${p}`)
      .set({ ...me.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const codes = (text: string, column: string) => {
    const { header, rows } = parseCsv(text.replace(/^\ufeff/, ''), { maxRows: 1000, lowercaseHeader: false });
    const at = header.indexOf(column);
    expect(at, `${column} in ${header.join()}`).toBeGreaterThanOrEqual(0);
    return rows.map((x) => x[at]!).sort();
  };
  const direct = async () =>
    codes((await get('/admin/customers/export?format=csv&search=TK-').buffer(true).expect(200)).text, 'customer_code');
  const ask = async (locale = 'en') => {
    const r = await post('/reports/exports', {
      source: { list: 'CUSTOMERS' },
      filters: { search: 'TK-' },
      format: 'CSV',
      locale,
    }).expect(202);
    return r.body.data as { id: string; info: { label: string; value: string }[] };
  };
  const file = async (id: string) => {
    await h.app.get(ExportRunner).drain();
    const link = (await post(`/reports/exports/${id}/download`).expect(200)).body.data.url as string;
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
    // the headings of a file are labels in the job's language; the code is its first column
    return parseCsv((r.body as Buffer).toString('utf8').replace(/^\ufeff/, ''), {
      maxRows: 1000,
      lowercaseHeader: false,
    })
      .rows.map((x) => x[0]!)
      .sort();
  };
  const options = async () => {
    const o = (await get('/reports/exports/options').expect(200)).body.data as Record<string, unknown>;
    expect(ExportOptions.parse(o)).toEqual(o); // no field that is not in the contract
    return o as { lists: string[]; narrower?: string[] };
  };
  const both = (a: string[], b: string[]) => a.filter((x) => b.includes(x));

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-three-')),
    });
    A = await seedTestTenant(h, 'TKA');
    const { tenantId } = A;
    meId = (await h.owner.user.findFirstOrThrow({ where: { tenantId, mobile: '9876543211' } })).id;
    // the person stands in both trees; four others in the one, the other, both or none of the two subtrees
    const since = new Date('2026-01-01');
    const place = (userId: string, treeKey: string, nodeId: string) =>
      h.owner.nodeUserAssignment.create({
        data: { tenantId, userId, treeKey, nodeId, isPrimary: true, effectiveFrom: since },
      });
    await h.owner.nodeUserAssignment.deleteMany({ where: { userId: meId } });
    await place(meId, 'ORG_REPORTING', A.nodeIds.ORG_REPORTING!.mgr!);
    await place(meId, 'TERRITORY', A.nodeIds.TERRITORY!.state!);
    const city = A.nodeIds.TERRITORY!.city!;
    const people: [string, string | null][] = [
      ['me', meId],
      ['nobody', null],
    ];
    for (const [i, name] of ['line', 'area', 'both', 'none'].entries()) {
      const u = await h.owner.user.create({
        data: {
          tenantId,
          name: `Person ${name}`,
          employeeCode: `TK-${name}`,
          mobile: `987654880${i}`,
          status: 'ACTIVE',
        },
      });
      people.push([name, u.id]);
      if (name === 'line' || name === 'both') await place(u.id, 'ORG_REPORTING', A.nodeIds.ORG_REPORTING!.team!);
      if (name === 'area' || name === 'both') await place(u.id, 'TERRITORY', city);
    }
    await h.owner.customer.createMany({
      data: people.flatMap(([name, assignedUserId]) =>
        [city, null].map((territoryNodeId) => ({
          id: randomUUID(),
          tenantId,
          code: `TK-${name}-${territoryNodeId ? 'in' : 'out'}`,
          name: 'Three keys',
          status: 'ACTIVE',
          assignedUserId,
          territoryNodeId,
        })),
      ),
    });
    const role = async (key: string, permissionKeys: string[]) => {
      const channel = { calculatedChannel: 'WEB', confirmedChannel: 'WEB' } as const;
      const r = await h.owner.role.create({
        data: { tenantId, key, name: key, status: 'ACTIVE', dataScope: 'OWN', permissionKeys, ...channel },
      });
      await h.owner.userRole.create({ data: { tenantId, userId: meId, roleId: r.id } });
      return r.id;
    };
    await h.owner.userRole.deleteMany({ where: { userId: meId } });
    roles.view = await role('TK_VIEW', ['portal.org.access', 'customer.record.view']);
    roles.exp = await role('TK_EXPORT', ['customer.record.export']);
    roles.run = await role('TK_RUN', ['report.export.run']);
    await bump();
    me = await webLogin(h, A.code, '9876543211');
    for (const s of ['REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG'] as const) {
      await set([s, s, s]);
      alone.set(s, await direct());
    }
  }, 120_000);
  afterEach(async () => {
    await h.owner.exportJob.updateMany({
      where: { status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'CANCELLED', leaseUntil: null },
    });
    await holdsRun(true);
  });
  afterAll(async () => h?.close());

  it('the test itself: the two subtrees overlap, neither is inside the other, the organization has more', () => {
    const [line, area] = [alone.get('REPORTING_SUBTREE')!, alone.get('TERRITORY_SUBTREE')!];
    expect(both(line, area).length).toBeGreaterThan(0);
    expect(line.filter((x) => !area.includes(x)).length).toBeGreaterThan(0);
    expect(area.filter((x) => !line.includes(x)).length).toBeGreaterThan(0);
    expect(alone.get('ORG')!.length).toBeGreaterThan(new Set([...line, ...area]).size);
  });

  const cases: { three: Three; file: () => string[]; screen: () => string[]; narrower: boolean }[] = [
    // the screen shows the organization, the export center only the team
    {
      three: ['ORG', 'ORG', 'REPORTING_SUBTREE'],
      file: () => alone.get('REPORTING_SUBTREE')!,
      screen: () => alone.get('ORG')!,
      narrower: true,
    },
    // reporting line on the screen, territory for the export center: what is in both, never "the narrower one"
    {
      three: ['REPORTING_SUBTREE', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE'],
      file: () => both(alone.get('REPORTING_SUBTREE')!, alone.get('TERRITORY_SUBTREE')!),
      screen: () => alone.get('REPORTING_SUBTREE')!,
      narrower: true,
    },
    // the export key of customers is narrower: the direct file is too, and the sentence is said as well
    {
      three: ['ORG', 'TERRITORY_SUBTREE', 'ORG'],
      file: () => alone.get('TERRITORY_SUBTREE')!,
      screen: () => alone.get('TERRITORY_SUBTREE')!,
      narrower: true,
    },
    // equal scopes, and a wider key that changes nothing: no sentence
    { three: ['ORG', 'ORG', 'ORG'], file: () => alone.get('ORG')!, screen: () => alone.get('ORG')!, narrower: false },
    {
      three: ['REPORTING_SUBTREE', 'REPORTING_SUBTREE', 'REPORTING_SUBTREE'],
      file: () => alone.get('REPORTING_SUBTREE')!,
      screen: () => alone.get('REPORTING_SUBTREE')!,
      narrower: false,
    },
    {
      three: ['TERRITORY_SUBTREE', 'ORG', 'ORG'],
      file: () => alone.get('TERRITORY_SUBTREE')!,
      screen: () => alone.get('TERRITORY_SUBTREE')!,
      narrower: false,
    },
  ];
  for (const c of cases)
    it(`view ${c.three[0]}, customer export ${c.three[1]}, report.export.run ${c.three[2]}`, async () => {
      await set(c.three);
      const job = await ask();
      expect(await file(job.id)).toEqual(c.file());
      // the direct route: view ∩ customer export, as before Phase 11
      expect(await direct()).toEqual(c.screen());
      const o = await options();
      expect(o.lists).toEqual(['CUSTOMERS']);
      if (c.narrower) {
        expect(o.narrower).toEqual(['CUSTOMERS']);
        expect(job.info).toContainEqual(narrowerLine('en'));
      } else {
        expect('narrower' in o).toBe(false);
        expect(job.info.map((x) => x.label)).not.toContain(narrowerLine('en').label);
      }
    });

  it('the sentence is said as the scopes are when the file is made, not when it was asked for', async () => {
    const info = async (id: string) =>
      ((await get(`/reports/exports/${id}`).expect(200)).body.data as { info: { label: string; value: string }[] })
        .info;
    // asked with equal scopes, made after report.export.run became the team's
    await set(['ORG', 'ORG', 'ORG']);
    const later = await ask();
    expect(later.info).not.toContainEqual(narrowerLine('en'));
    await set(['ORG', 'ORG', 'REPORTING_SUBTREE']);
    expect(await file(later.id)).toEqual(alone.get('REPORTING_SUBTREE')!);
    expect(await info(later.id)).toContainEqual(narrowerLine('en'));
    // and the other way round: asked narrower, made with equal scopes
    const wider = await ask();
    expect(wider.info).toContainEqual(narrowerLine('en'));
    await set(['ORG', 'ORG', 'ORG']);
    expect(await file(wider.id)).toEqual(alone.get('ORG')!);
    expect(await info(wider.id)).not.toContainEqual(narrowerLine('en'));
  });

  it('the sentence in the language of the job', async () => {
    await set(['ORG', 'ORG', 'REPORTING_SUBTREE']);
    for (const locale of ['hi', 'mr'] as const) {
      const job = await ask(locale);
      expect(job.info).toContainEqual(narrowerLine(locale));
      expect(narrowerLine(locale).value).not.toBe(narrowerLine('en').value);
      expect((await get(`/reports/exports/${job.id}`).expect(200)).body.data.info).toEqual(job.info);
    }
  });

  it('without report.export.run: no file from the export center, the direct route as before', async () => {
    await set(['ORG', 'ORG', 'REPORTING_SUBTREE']);
    await holdsRun(false);
    const r = await post('/reports/exports', { source: { list: 'CUSTOMERS' }, filters: {}, format: 'CSV' });
    expect(r.status).toBe(403);
    expect(await direct()).toEqual(alone.get('ORG')!);
    // the whole export center needs the key: its options too
    expect((await get('/reports/exports/options')).status).toBe(403);
  });

  it('the scope of report.export.run became smaller after the file was made: 403 EXPORT_SCOPE_CHANGED', async () => {
    for (const [before, after] of [
      [
        ['ORG', 'ORG', 'ORG'],
        ['ORG', 'ORG', 'REPORTING_SUBTREE'],
      ],
      [
        ['REPORTING_SUBTREE', 'REPORTING_SUBTREE', 'REPORTING_SUBTREE'],
        ['REPORTING_SUBTREE', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE'],
      ],
    ] as [Three, Three][]) {
      await set(before);
      const { id } = await ask();
      await file(id);
      await set(after);
      const r = await post(`/reports/exports/${id}/download`);
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('EXPORT_SCOPE_CHANGED');
      // the direct route does not look at report.export.run
      expect(await direct()).toEqual(alone.get(before[0])!);
    }
  });
});
