import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { readJpegExif } from '../../src/files/content.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { STANDARD_REPORTS } from '../../prisma/seed-reports.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import { jpegWithExif, sha256 } from '../support/files.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const STANDARD = ['portal.org.access', 'report.standard.view'];
const KEYS = [...STANDARD, 'visit.record.view', 'att.record.view', 'customer.record.view', 'report.export.run'];
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
/** Coordinates nobody else in the database has, so a search of the whole answer finds them wherever they are */
const LAT = 18.123457;
const LNG = 74.654321;
const WRITTEN = [String(LAT), String(LNG), '18.12345', '74.65432'];

/**
 * §4.2d (P11-C72/C73, B6d): the places of other people as the caller may see them. Exact for the caller's own records
 * and for people in scope with `gps.timeline.view`, while the GPS module is on; otherwise no position anywhere, and the
 * check-in distance OUTSIDE rounded up to 100 m and limited (radius 200, limit 1,000: the example of the contract).
 *
 *   Pos   Mon  seven unplanned visits at the customers D180 … D7420, stored distance as in the name, with positions
 *   Joint      a joint participant of the visit at D640, no key for places
 *   lead       the whole organization without `gps.timeline.view`; mgr the same with it
 */
describeDb('Phase 11 B6d — positions of other people (§4.2d)', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const phone: Record<string, Session> = {};
  const ids: Record<string, string> = {};
  const visits: Record<string, string> = {};
  const runner = () => h.app.get(ExportRunner);
  const EXAMPLE: [stored: number, result: string, limited: string][] = [
    [180, 'INSIDE', '180.00'],
    [201, 'OUTSIDE', '300.00'],
    [300, 'OUTSIDE', '300.00'],
    [640, 'OUTSIDE', '700.00'],
    [1000, 'OUTSIDE', '1000.00'],
    [1001, 'OUTSIDE', '1000.00+'],
    [7420, 'OUTSIDE', '1000.00+'],
  ];

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-b6d-')),
    });
    org = await rptFix(h, 'RPS');
    const { tenantId, f } = org;
    const o = h.owner;
    await org.person('Pos', 'RX1');
    await org.person('Joint', 'RX2');
    const field = await o.role.findFirstOrThrow({
      where: { tenantId, deletedAt: null, permissionKeys: { has: 'att.record.mark' } },
      orderBy: { createdAt: 'asc' },
    });
    for (const n of ['Pos', 'Joint'])
      await o.userRole.create({ data: { tenantId, userId: org.p[n]!, roleId: field.id } });
    for (const [i, [stored, result]] of EXAMPLE.entries()) {
      const c = await o.customer.create({
        data: { id: randomUUID(), tenantId, code: `RPS-D${stored}`, name: `D${stored}`, assignedUserId: org.p.Pos! },
      });
      ids[`D${stored}`] = c.id;
      visits[`D${stored}`] = (
        await o.visit.create({
          data: {
            id: randomUUID(),
            tenantId,
            customerId: c.id,
            userId: org.p.Pos!,
            plannedDate: new Date(`${RPT.mon}T00:00:00Z`),
            ...f.visitDone,
            source: 'UNPLANNED',
            checkInAt: ist(RPT.mon, `1${i}:00`),
            checkOutAt: ist(RPT.mon, `1${i}:20`),
            completedAt: ist(RPT.mon, `1${i}:20`),
            durationMin: 20,
            checkInDistanceM: stored,
            radiusResult: result,
            checkInLat: LAT,
            checkInLng: LNG,
            checkInAccuracyM: 7,
            checkOutLat: LAT,
            checkOutLng: LNG,
          },
        })
      ).id;
    }
    await o.visitEvent.create({
      data: {
        tenantId,
        visitId: visits.D640!,
        kind: 'CHECK_IN',
        at: ist(RPT.mon, '13:00'),
        lat: LAT,
        lng: LNG,
        accuracyM: 7,
        data: { place: { latitude: LAT, longitude: LNG } },
      },
    });
    await o.visitParticipant.create({
      data: { tenantId, visitId: visits.D640!, userId: org.p.Joint!, role: 'JOINT', joinedAt: ist(RPT.mon, '13:05') },
    });
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      lead: { name: 'Pos lead', mobile: '9000008301', places: [], grants: [{ scope: 'ORG', keys: KEYS }] },
      mgr: {
        name: 'Pos manager',
        mobile: '9000008302',
        places: [],
        grants: [{ scope: 'ORG', keys: [...KEYS, 'gps.timeline.view'] }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, f, v);
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, f.T.code, v.mobile, DEMO_PASSWORD);
    for (const n of ['Pos', 'Joint']) {
      const u = await o.user.findUniqueOrThrow({ where: { id: org.p[n]! } });
      phone[n] = await login(h, f.T.code, u.mobile);
    }
    // radius 200 and limit 1,000, as in the example
    await settings('visits', { visit: { radiusM: 200 } });
    await module(true);
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const get = (who: WebSession | Session, p: string) => h.http().get(`${api}${p}`).set(who.headers);
  const ok = async <T>(who: WebSession | Session, p: string): Promise<T> => {
    const r = await get(who, p);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as T;
  };
  const patchModule = async (key: string, body: object) => {
    const all = await ok<{ policyVersion: number; modules: { key: string; version: number }[] }>(
      s.admin!,
      '/admin/modules',
    );
    const m = all.modules.find((x) => x.key === key)!;
    return h
      .http()
      .patch(`${api}/admin/modules/${key}`)
      .set(s.admin!.headers)
      .send({ version: m.version, policyVersion: all.policyVersion, reason: 'integration test', ...body });
  };
  async function settings(key: string, value: object) {
    const r = await patchModule(key, { settings: value });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  async function module(enabled: boolean) {
    const r = await patchModule('gps_tracking', { enabled });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  /** No stored coordinate anywhere in the answer */
  const noPlace = (body: unknown) => {
    const text = JSON.stringify(body);
    for (const x of WRITTEN) expect(text).not.toContain(x);
  };

  type Row = {
    id: string;
    customerName?: string;
    customer?: { name: string };
    checkInDistanceM: number | null;
    checkInDistanceOver?: true;
    checkInDistanceRounded?: true;
  };
  const listed = async (who: WebSession) => {
    const rows = await ok<Row[]>(who, `/admin/visits?date=${RPT.mon}&userId=${org.p.Pos}&pageSize=50`);
    return Object.fromEntries(
      Object.entries(visits).map(([name, id]) => {
        const r = rows.find((x) => x.id === id)!;
        return [name, `${r.checkInDistanceM}${r.checkInDistanceOver ? '+' : ''}${r.checkInDistanceRounded ? '~' : ''}`];
      }),
    );
  };

  it('the example of the contract on the visit list: limited for the lead, exact with gps.timeline.view', async () => {
    const lead = await listed(s.lead!);
    const mgr = await listed(s.mgr!);
    for (const [stored, result, limited] of EXAMPLE) {
      const shown = limited.replace('.00', '').replace('+', '');
      // rounded: every limited OUTSIDE value, also one that was already a full 100 (otherwise its absence tells)
      const marks = `${limited.endsWith('+') ? '+' : ''}${result === 'OUTSIDE' ? '~' : ''}`;
      expect(lead[`D${stored}`], `D${stored}`).toBe(`${shown}${marks}`);
      expect(mgr[`D${stored}`]).toBe(String(stored));
    }
  });

  it('visit page: no position of somebody else anywhere for the lead, and no location log; all of it for mgr', async () => {
    const logs = () =>
      h.owner.locationAccessAudit.count({
        where: { tenantId: org.f.tenantId, actorUserId: ids.lead!, kind: 'VISIT_DETAIL' },
      });
    const before = await logs();
    const r = await get(s.lead!, `/admin/visits/${visits.D640}`).expect(200);
    noPlace(r.body);
    expect(r.body.data).toMatchObject({
      checkInLat: null,
      checkInLng: null,
      checkOutLat: null,
      checkInDistanceM: 700,
      checkInDistanceRounded: true,
      positionsHidden: true,
    });
    expect(await logs()).toBe(before);
    const m = (await get(s.mgr!, `/admin/visits/${visits.D640}`).expect(200)).body.data;
    expect(m).toMatchObject({ checkInLat: LAT, checkInLng: LNG, checkInDistanceM: 640 });
    expect(m.positionsHidden).toBeUndefined();
    expect(m.checkInDistanceRounded).toBeUndefined();
  });

  it('the phone: own visits exact; the joint participant without the key gets them limited, the markers too', async () => {
    type Pull = { changes: { id: string; record?: Record<string, unknown> }[] };
    const pull = async (who: Session) => {
      const all: Pull['changes'] = [];
      let cursor = '';
      for (let i = 0; i < 20; i++) {
        const d = await ok<Pull & { nextCursor: string; hasMore: boolean }>(
          who,
          `/mobile/sync/pull?dataset=visits${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        );
        all.push(...d.changes);
        cursor = d.nextCursor;
        if (!d.hasMore) break;
      }
      return all;
    };
    const own = (await pull(phone.Pos!)).find((x) => x.id === visits.D640)!;
    expect(own.record).toMatchObject({ checkInLat: LAT, checkInDistanceM: 640 });
    const joint = await pull(phone.Joint!);
    const seen = joint.find((x) => x.id === visits.D640);
    expect(seen?.record).toMatchObject({
      checkInLat: null,
      checkInLng: null,
      checkInDistanceM: 700,
      checkInDistanceRounded: true,
      positionsHidden: true,
    });
    noPlace(joint);
  });

  it('module off: exact for everybody who may see the visit; on again: limited at the next request', async () => {
    await module(false);
    try {
      expect((await listed(s.lead!)).D7420).toBe('7420');
      const d = (await get(s.lead!, `/admin/visits/${visits.D640}`).expect(200)).body.data;
      expect(d).toMatchObject({ checkInLat: LAT, checkInDistanceM: 640 });
    } finally {
      await module(true);
    }
    expect((await listed(s.lead!)).D7420).toBe('1000+~');
  });

  it('the limit is never below the radius: saving either of the two so is refused', async () => {
    const limit = await patchModule('gps_tracking', { settings: { gps: { checkInDistanceLimitM: 100 } } });
    expect(limit.status).toBe(400);
    expect(JSON.stringify(limit.body.error.details)).toContain('RANGE');
    const radius = await patchModule('visits', { settings: { visit: { radiusM: 1500 } } });
    expect(radius.status).toBe(400);
    expect(JSON.stringify(radius.body.error.details)).toContain('RANGE');
    // allowed: a limit of 650 counts as 700
    await settings('gps_tracking', { gps: { checkInDistanceLimitM: 650 } });
    try {
      expect((await listed(s.lead!)).D1000).toBe('700+~');
    } finally {
      await settings('gps_tracking', { gps: { checkInDistanceLimitM: 1000 } });
    }
  });

  // ───────────────────────────── RPT-12: screen and file ─────────────────────────────

  type Screen = {
    columns: { key: string; label: string }[];
    rows: { key: string; cells: Record<string, unknown> }[];
  };
  const report = {
    filters: { period: { from: RPT.from, to: RPT.to }, userId: '' },
    columns: ['customer', 'distance_m'],
  };
  const body = (sort?: object) => ({
    ...report,
    filters: { ...report.filters, userId: org.p.Pos },
    ...(sort ? { sort } : {}),
  });
  const metres = (c: unknown) => {
    const m = c as { value: string; over?: true } | null;
    return m ? `${m.value}${m.over ? '+' : ''}` : '-';
  };
  const screen = async (who: string, sort?: object) => {
    const r = await h
      .http()
      .post(`${api}/reports/RPT-12/run`)
      .set(s[who]!.headers)
      .send({ ...body(sort), pageSize: 100 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Screen;
  };
  const shownOf = (r: Screen) =>
    r.rows.map((x) => `${(x.cells.customer as { name: string }).name} ${metres(x.cells.distance_m)}`);
  const file = async (who: string, columns?: string[]) => {
    const r = await h
      .http()
      .post(`${api}/reports/exports`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send({
        source: { report: 'RPT-12' },
        ...body({ key: 'distance_m', dir: 'DESC' }),
        ...(columns ? { columns } : {}),
        format: 'CSV',
        locale: 'en',
      });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await runner().drain();
    const id = (r.body.data as { id: string }).id;
    const job = await h.http().get(`${api}/reports/exports/${id}`).set(s[who]!.headers).expect(200);
    expect(job.body.data.status, JSON.stringify(job.body.data)).toBe('READY');
    const link = await h
      .http()
      .post(`${api}/reports/exports/${id}/download`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() });
    return { id, link, csv: link.status === 200 ? await csv(link.body.data.url as string) : null };
  };
  const csv = async (url: string) => {
    const r = await h
      .http()
      .get(new URL(url, 'http://x').pathname)
      .buffer(true)
      .parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => done(null, Buffer.concat(parts)));
      })
      .expect(200);
    return parseCsv((r.body as Buffer).toString('utf8').replace(/^\ufeff/, ''), {
      maxRows: 5000,
      lowercaseHeader: false,
    });
  };

  it('RPT-12: METERS cells as the viewer may see them; the order is by the value sent', async () => {
    const sort = { key: 'distance_m', dir: 'DESC' };
    const lead = await screen('lead', sort);
    // by the limited values only: 7420, 1001 and 1000 are all "1000" and come in the further order of the report among
    // them, so nothing of the real distance is in the order
    const got = shownOf(lead);
    expect(got.map((x) => x.split(' ')[1]!.replace('+', ''))).toEqual([
      '1000.00',
      '1000.00',
      '1000.00',
      '700.00',
      '300.00',
      '300.00',
      '180.00',
    ]);
    expect([...got].sort()).toEqual(
      [
        'D1001 1000.00+',
        'D7420 1000.00+',
        'D1000 1000.00',
        'D640 700.00',
        'D201 300.00',
        'D300 300.00',
        'D180 180.00',
      ].sort(),
    );
    noPlace(lead);
    expect(shownOf(await screen('mgr', sort))).toEqual([
      'D7420 7420.00',
      'D1001 1001.00',
      'D1000 1000.00',
      'D640 640.00',
      'D300 300.00',
      'D201 201.00',
      'D180 180.00',
    ]);
  });

  it('RPT-12 as a file: the number and "More than this distance", the same as the screen, with and without the key', async () => {
    for (const who of ['lead', 'mgr']) {
      const shown = await screen(who, { key: 'distance_m', dir: 'DESC' });
      const { csv: got } = await file(who);
      const { header, rows } = got!;
      const at = header.indexOf(shown.columns.find((c) => c.key === 'distance_m')!.label);
      expect(header[at + 1]).toBe('More than this distance');
      expect(
        rows.map((r) => `${r[at]}${r[at + 1] === 'Yes' ? '+' : ''}`),
        who,
      ).toEqual(shown.rows.map((r) => metres(r.cells.distance_m)));
      expect(rows.every((r) => ['Yes', 'No'].includes(r[at + 1]!))).toBe(true);
    }
  });

  it("a file with exact distances of others needs gps.timeline.view at the download; the lead's file does not", async () => {
    const mgr = await file('mgr');
    // without the distance in it, only ordered by the exact distances: the order tells them
    const sorted = await file('mgr', ['customer']);
    const lead = await file('lead');
    expect([mgr.link.status, sorted.link.status, lead.link.status]).toEqual([200, 200, 200]);
    const roles = await h.owner.userRole.findMany({ where: { tenantId: org.f.tenantId, userId: ids.mgr! } });
    const withKey = await h.owner.role.findFirstOrThrow({
      where: { id: { in: roles.map((r) => r.roleId) }, permissionKeys: { has: 'gps.timeline.view' } },
    });
    const keys = withKey.permissionKeys;
    await h.owner.role.update({
      where: { id: withKey.id },
      data: { permissionKeys: keys.filter((k) => k !== 'gps.timeline.view') },
    });
    await h.owner.tenant.update({ where: { id: org.f.tenantId }, data: { authzVersion: { increment: 1 } } });
    try {
      s.mgr = await webLogin(h, org.f.T.code, '9000008302', DEMO_PASSWORD);
      const again = await h
        .http()
        .post(`${api}/reports/exports/${mgr.id}/download`)
        .set({ ...s.mgr.headers, 'Idempotency-Key': randomUUID() });
      expect(again.status, JSON.stringify(again.body)).not.toBe(200);
      const order = await h
        .http()
        .post(`${api}/reports/exports/${sorted.id}/download`)
        .set({ ...s.mgr.headers, 'Idempotency-Key': randomUUID() });
      expect(order.status, JSON.stringify(order.body)).not.toBe(200);
      // the lead never had exact values of others in the file: nothing to lose
      await h
        .http()
        .post(`${api}/reports/exports/${lead.id}/download`)
        .set({ ...s.lead!.headers, 'Idempotency-Key': randomUUID() })
        .expect(200);
    } finally {
      await h.owner.role.update({ where: { id: withKey.id }, data: { permissionKeys: keys } });
      await h.owner.tenant.update({ where: { id: org.f.tenantId }, data: { authzVersion: { increment: 1 } } });
      s.mgr = await webLogin(h, org.f.T.code, '9000008302', DEMO_PASSWORD);
    }
  });

  it('upgrade: RPT-12 of phase 10 becomes METERS, twice the same; settings and saved views with it still open', async () => {
    const MIGRATION = 'prisma/migrations/20270302100000_phase11_b6d_positions/migration.sql';
    const sql = readFileSync(MIGRATION, 'utf8');
    const update = sql.slice(sql.indexOf('UPDATE "report_definitions"')).split(';')[0]!;
    const columns = async () =>
      (await h.owner.reportDefinition.findUniqueOrThrow({ where: { code: 'RPT-12' } })).columns as {
        key: string;
        type: string;
      }[];
    const now = await columns();
    // as the seed has it: the same columns, distance_m METERS
    const seed = STANDARD_REPORTS.find((r) => r.code === 'RPT-12')!;
    expect(now.map((c) => `${c.key}:${c.type}`)).toEqual(seed.columns.map((c) => `${c.key}:${c.type}`));
    // the default of phase 10, then the migration twice
    await h.owner.$executeRaw`UPDATE report_definitions d
      SET columns = (SELECT jsonb_agg(CASE WHEN e->>'key' = 'distance_m' THEN jsonb_set(e, '{type}', '"NUMBER"') ELSE e END
                                      ORDER BY i) FROM jsonb_array_elements(d.columns) WITH ORDINALITY x(e, i))
      WHERE d.code = 'RPT-12'`;
    expect((await columns()).find((c) => c.key === 'distance_m')!.type).toBe('NUMBER');
    await h.owner.$executeRawUnsafe(update);
    await h.owner.$executeRawUnsafe(update);
    expect(await columns()).toEqual(now);

    // the organization's setting of the report and a saved view that sorts by the distance
    await h.owner.reportSetting.upsert({
      where: { tenantId_code: { tenantId: org.f.tenantId, code: 'RPT-12' } },
      create: { tenantId: org.f.tenantId, code: 'RPT-12', defaultColumns: ['customer', 'distance_m'] },
      update: { defaultColumns: ['customer', 'distance_m'] },
    });
    const view = await h.owner.savedReportView.create({
      data: {
        tenantId: org.f.tenantId,
        ownerUserId: ids.lead!,
        name: 'Far away first',
        source: 'STANDARD',
        reportCode: 'RPT-12',
        query: {
          filters: { period: { from: RPT.from, to: RPT.to }, userId: org.p.Pos },
          sort: { key: 'distance_m', dir: 'DESC' },
        },
      },
    });
    const r = await h
      .http()
      .post(`${api}/reports/RPT-12/run`)
      .set(s.lead!.headers)
      .send({ ...(view.query as object), pageSize: 100 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const shown = r.body.data as Screen & { totals: { cells: Record<string, unknown> } };
    expect(shown.columns.map((c) => c.key)).toEqual(['customer', 'distance_m']);
    expect(shown.rows.map((x) => metres(x.cells.distance_m))[0]).toMatch(/^1000\.00\+?$/);
    // never added up, for nobody
    expect(shown.totals.cells.distance_m ?? null).toBeNull();
    await h.owner.reportSetting.delete({ where: { tenantId_code: { tenantId: org.f.tenantId, code: 'RPT-12' } } });
  });

  // ───────────────────────────── photos ─────────────────────────────

  it('a photo of somebody else: delivered without its position, the original unchanged; unreadable → 409', async () => {
    const upload = async (body: Buffer) => {
      const t = (
        await h
          .http()
          .post(`${api}/files/presign-upload`)
          .set({ ...phone.Pos!.headers, 'Idempotency-Key': randomUUID() })
          .send({
            purpose: 'VISIT_PHOTO',
            mime: 'image/jpeg',
            sizeBytes: body.length,
            sha256: sha256(body),
            parent: { type: 'visit', id: visits.D640 },
          })
          .expect(200)
      ).body.data as { fileId: string; url: string; headers: Record<string, string> };
      const u = new URL(t.url);
      await h
        .http()
        .put(u.pathname + u.search)
        .set('Content-Type', t.headers['Content-Type'] ?? 'image/jpeg')
        .send(body)
        .expect(200);
      await h
        .http()
        .post(`${api}/files/${t.fileId}/complete`)
        .set(phone.Pos!.headers)
        .send({ sha256: sha256(body) })
        .expect(200);
      return t.fileId;
    };
    const fetch = async (url: string) =>
      (
        await h
          .http()
          .get(new URL(url).pathname + new URL(url).search)
          .buffer(true)
          .parse((res, done) => {
            const parts: Buffer[] = [];
            res.on('data', (c: Buffer) => parts.push(c));
            res.on('end', () => done(null, Buffer.concat(parts)));
          })
          .expect(200)
      ).body as Buffer;
    const original = jpegWithExif();
    const id = await upload(original);
    const download = (who: WebSession) =>
      h
        .http()
        .post(`${api}/files/${id}/presign-download`)
        .set({ ...who.headers, 'Idempotency-Key': randomUUID() });
    const lead = await download(s.lead!).expect(200);
    expect(lead.body.data.positionRemoved).toBe(true);
    const copy = await fetch(lead.body.data.url as string);
    expect(copy.length).toBe(original.length);
    expect(copy.equals(original)).toBe(false);
    expect(readJpegExif(copy)).toMatchObject({ lat: null, lng: null });
    expect(readJpegExif(original)).toMatchObject({ lat: expect.any(Number) as number });
    const mgr = await download(s.mgr!).expect(200);
    expect(mgr.body.data.positionRemoved).toBeUndefined();
    expect((await fetch(mgr.body.data.url as string)).equals(original)).toBe(true);
    // the file description of the visit page: no position of the photo for the lead
    noPlace((await get(s.lead!, `/admin/visits/${visits.D640}`).expect(200)).body);

    const broken = Buffer.from(jpegWithExif({ pad: 'x' }));
    broken.writeUInt32LE(5000, 12 + 4); // IFD0 beyond the block: can not be read for sure
    const bad = await upload(broken);
    const refused = await h
      .http()
      .post(`${api}/files/${bad}/presign-download`)
      .set({ ...s.lead!.headers, 'Idempotency-Key': randomUUID() });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'CONFLICT',
      message: 'Only people who may see locations can open this photo.',
      details: expect.objectContaining({ reason: 'POSITION_NOT_REMOVABLE' }),
    });
  });
});
