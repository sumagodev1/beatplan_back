import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { readJpegExif } from '../../src/files/content.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { RELOAD_SETTING, reloadSlotMs } from '../../src/rbac/position-access.js';
import { encodeCursor } from '../../src/sync/cursor.js';
import { STANDARD_REPORTS } from '../../prisma/seed-reports.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { jpegWithExif, sha256 } from '../support/files.js';
import { chunk, heic, png, riff, webp } from '../support/images.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  platformLogin,
  syncOp,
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
 * A place field that was hidden is null as a whole, never an object with empty coordinates: released phones (up to build 9)
 * call a number function on a place that is not null (review of B6d). Walks the whole JSON, repeated groups included.
 */
const PLACE_KEYS = /^(lat|lng|lon|long|latitude|longitude|accuracy|accuracyM|capturedAt)$/;
function noEmptyPlace(x: unknown, path = '$'): void {
  if (Array.isArray(x)) return x.forEach((y, i) => noEmptyPlace(y, `${path}[${i}]`));
  if (!x || typeof x !== 'object') return;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o);
  const empty = keys.some((k) => /^(lat|lng|latitude|longitude)$/.test(k) && o[k] === null);
  expect(empty && keys.every((k) => PLACE_KEYS.test(k)), `an empty place at ${path}`).toBe(false);
  for (const k of keys) noEmptyPlace(o[k], `${path}.${k}`);
}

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
      // the audit trail: every right there is, still no position (P11-C83)
      auditor: {
        name: 'Pos auditor',
        mobile: '9000008303',
        places: [],
        grants: [{ scope: 'ORG', keys: [...KEYS, 'gps.timeline.view', 'audit.log.view', 'audit.log.export'] }],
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
  const file = async (who: string, columns?: string[], userId: string = org.p.Pos!) => {
    const r = await h
      .http()
      .post(`${api}/reports/exports`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send({
        source: { report: 'RPT-12' },
        ...body({ key: 'distance_m', dir: 'DESC' }),
        filters: { ...report.filters, userId },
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

  it('a file made while the GPS module was off keeps its exact distances only for who may see them once it is on', async () => {
    // a visit of the lead's own, so that a file of own rows can be made
    const c = await h.owner.customer.create({
      data: { id: randomUUID(), tenantId: org.f.tenantId, code: 'RPS-OWN', name: 'Own', assignedUserId: ids.lead! },
    });
    await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: org.f.tenantId,
        customerId: c.id,
        userId: ids.lead!,
        plannedDate: new Date(`${RPT.mon}T00:00:00Z`),
        ...org.f.visitDone,
        source: 'UNPLANNED',
        checkInAt: ist(RPT.mon, '18:00'),
        checkOutAt: ist(RPT.mon, '18:20'),
        completedAt: ist(RPT.mon, '18:20'),
        durationMin: 20,
        checkInDistanceM: 7420,
        radiusResult: 'OUTSIDE',
      },
    });
    await module(false);
    let others: Awaited<ReturnType<typeof file>>;
    let own: Awaited<ReturnType<typeof file>>;
    try {
      others = await file('lead');
      own = await file('lead', undefined, ids.lead);
      expect([others.link.status, own.link.status]).toEqual([200, 200]);
      // exact in the file while the module is off
      expect(JSON.stringify(others.csv)).toContain('7420');
    } finally {
      await module(true);
    }
    const again = (id: string) =>
      h
        .http()
        .post(`${api}/reports/exports/${id}/download`)
        .set({ ...s.lead!.headers, 'Idempotency-Key': randomUUID() });
    const refused = await again(others.id);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    // own rows: exact for the person anyway
    expect((await again(own.id)).status).toBe(200);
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

  it('a radius under the old name visitRadiusMeters: the migration takes it for the limit; other settings still save', async () => {
    const tenantId = org.f.tenantId;
    const sql = readFileSync('prisma/migrations/20270302100000_phase11_b6d_positions/migration.sql', 'utf8');
    const limits = sql.slice(sql.indexOf('UPDATE "tenants"')).split(';')[0]!;
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
    const kept = t.policyDefaults as Record<string, Record<string, unknown>>;
    const old = { ...kept, visitRadiusMeters: 1450, visit: { ...kept.visit }, gps: { ...kept.gps } };
    delete old.visit.radiusM;
    delete old.gps.checkInDistanceLimitM;
    const stored = async () =>
      (
        (await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } }))
          .policyDefaults as { gps?: { checkInDistanceLimitM?: number } }
      ).gps?.checkInDistanceLimitM;
    const put = async (doc: object) => {
      await h.owner.tenant.update({
        where: { id: tenantId },
        data: { policyDefaults: doc as never, policyVersion: { increment: 1 } },
      });
    };
    try {
      await put(old);
      await h.owner.$executeRawUnsafe(limits);
      await h.owner.$executeRawUnsafe(limits);
      expect(await stored()).toBe(1500);
      // an organization of before the migration (no limit of its own: 1,000 < 1,450) can still save another setting
      await put(old);
      const r = await patchModule('visits', { settings: { visit: { photoRequired: false } } });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      // a change of the limit itself is still checked
      const low = await patchModule('gps_tracking', { settings: { gps: { checkInDistanceLimitM: 1100 } } });
      expect(low.status).toBe(400);
    } finally {
      await put(kept);
    }
  });

  // ───────────────────────────── photos ─────────────────────────────

  const upload = async (body: Buffer, mime = 'image/jpeg') => {
    const t = (
      await h
        .http()
        .post(`${api}/files/presign-upload`)
        .set({ ...phone.Pos!.headers, 'Idempotency-Key': randomUUID() })
        .send({
          purpose: 'VISIT_PHOTO',
          mime,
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
      .set('Content-Type', t.headers['Content-Type'] ?? mime)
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

  it('a photo of somebody else: delivered without its position, the original unchanged; unreadable → 409', async () => {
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
  it('PNG, WebP and HEIC through the real route: the copy has no position, the original stays, the owner gets it', async () => {
    const tiff = () => Buffer.from(jpegWithExif().subarray(12, 12 + 178));
    const exif = (b: Buffer) => b.toString('latin1').includes('GPS') || b.includes(tiff().subarray(130, 178));
    const kinds: [string, Buffer][] = [
      ['image/png', png(chunk('eXIf', tiff()))],
      ['image/webp', webp(riff('EXIF', Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff()])))],
      ['image/heic', heic(tiff())],
    ];
    for (const [mime, original] of kinds) {
      const id = await upload(original, mime);
      const ask = (who: WebSession | Session) =>
        h
          .http()
          .post(`${api}/files/${id}/presign-download`)
          .set({ ...who.headers, 'Idempotency-Key': randomUUID() });
      const lead = await ask(s.lead!);
      expect(lead.status, `${mime} ${JSON.stringify(lead.body)}`).toBe(200);
      expect(lead.body.data.positionRemoved, mime).toBe(true);
      const copy = await fetch(lead.body.data.url as string);
      expect(copy.length, mime).toBe(original.length);
      // the rationals of the coordinates are gone, the original still has them
      expect(copy.includes(tiff().subarray(130, 178)), mime).toBe(false);
      expect(exif(original)).toBe(true);
      const own = await ask(phone.Pos!).expect(200);
      expect(own.body.data.positionRemoved, mime).toBeUndefined();
      expect((await fetch(own.body.data.url as string)).equals(original), mime).toBe(true);
    }
  });

  it('hand-over conflicts: positions of the sender only for who may see them, on the web and on the phone', async () => {
    const k = await h.owner.visitHandoverConflict.create({
      data: {
        tenantId: org.f.tenantId,
        visitId: visits.D640!,
        operationId: randomUUID(),
        submittedBy: org.p.Pos!,
        heldBy: org.p.Joint!,
        handedOverAt: ist(RPT.mon, '12:00'),
        plannedDate: new Date(`${RPT.mon}T00:00:00Z`),
        cause: 'AFTER_HANDOVER',
        op: 'UPDATE',
        action: 'CHECK_IN',
        clientTime: ist(RPT.mon, '13:00'),
        payload: { checkInLat: LAT, checkInLng: LNG, place: { latitude: LAT, longitude: LNG }, note: 'shop' },
      },
    });
    type Conflict = { id: string; payload?: Record<string, unknown> | null; positionsHidden?: true };
    const of = async (who: WebSession | Session, p: string) =>
      (await ok<Conflict[]>(who, p)).find((x) => x.id === k.id)!;
    const lead = await get(s.lead!, `/admin/visits/handover-conflicts?visitId=${visits.D640}`).expect(200);
    noPlace(lead.body);
    expect((lead.body.data as Conflict[]).find((x) => x.id === k.id)).toBeDefined();
    const mgr = await of(s.mgr!, `/admin/visits/handover-conflicts?visitId=${visits.D640}`);
    expect(JSON.stringify(mgr)).toContain(String(LAT));
    // the phone: the sender gets what they sent, the one who held the visit no content and no place
    expect(JSON.stringify(await of(phone.Pos!, '/mobile/visits/handover-conflicts'))).toContain(String(LAT));
    const held = await get(phone.Joint!, '/mobile/visits/handover-conflicts').expect(200);
    noPlace(held.body);
  });

  it('attendance: the day without the places of somebody else, the distances limited; the register has none', async () => {
    const dayId = randomUUID();
    await h.owner.attendanceDay.create({
      data: {
        id: dayId,
        tenantId: org.f.tenantId,
        userId: org.p.Pos!,
        date: new Date(`${RPT.tue}T00:00:00Z`),
        statusCode: 'PRESENT',
        statusCodes: ['PRESENT'],
        checkInAt: ist(RPT.tue, '09:00'),
        checkOutAt: ist(RPT.tue, '18:00'),
        checkInLat: LAT,
        checkInLng: LNG,
        checkInAccuracyM: 7,
        checkInGeofence: { result: 'OUTSIDE', distanceM: 640, radiusM: 200, name: 'Office' },
        source: 'SYNC',
      },
    });
    await h.owner.attendanceEvent.create({
      data: {
        tenantId: org.f.tenantId,
        dayId,
        userId: org.p.Pos!,
        date: new Date(`${RPT.tue}T00:00:00Z`),
        kind: 'CHECK_IN',
        at: ist(RPT.tue, '09:00'),
        lat: LAT,
        lng: LNG,
        accuracyM: 7,
        geofence: { result: 'OUTSIDE', distanceM: 7420, radiusM: 200, name: 'Office' },
        source: 'SYNC',
        data: { place: { latitude: LAT, longitude: LNG } },
      },
    });
    type Day = {
      day: Record<string, unknown>;
      events: { lat: number | null; geofence: Record<string, unknown> | null }[];
      positionsHidden?: true;
    };
    const lead = await get(s.lead!, `/admin/attendance/days/${dayId}`).expect(200);
    noPlace(lead.body);
    const d = lead.body.data as Day;
    expect(d.positionsHidden).toBe(true);
    expect(d.day.checkInGeofence).toMatchObject({
      result: 'OUTSIDE',
      distanceM: 700,
      distanceRounded: true,
      name: 'Office',
    });
    expect(d.events[0]!.geofence).toMatchObject({ distanceM: 1000, distanceOver: true, radiusM: 200 });
    const m = await ok<Day>(s.mgr!, `/admin/attendance/days/${dayId}`);
    expect(m.day).toMatchObject({ checkInLat: LAT, checkInGeofence: { distanceM: 640 } });
    expect(m.events[0]).toMatchObject({ lat: LAT, geofence: { distanceM: 7420 } });
    const register = await get(s.lead!, `/admin/attendance/register?from=${RPT.mon}&to=${RPT.sun}&userId=${org.p.Pos}`);
    expect(register.status, JSON.stringify(register.body)).toBe(200);
    noPlace(register.body);
  });

  it('a plan without the GPS module: exact for everybody who may see it, on the web and the phone; back again: limited', async () => {
    const plan = async (enabled: boolean | null) => {
      const key = { tenantId_featureKey: { tenantId: org.f.tenantId, featureKey: 'gps_tracking' } };
      if (enabled === null) await h.owner.tenantEntitlementOverride.delete({ where: key });
      else
        await h.owner.tenantEntitlementOverride.upsert({
          where: key,
          create: { tenantId: org.f.tenantId, featureKey: 'gps_tracking', enabled, reason: 'test' },
          update: { enabled },
        });
      await h.owner.tenant.update({ where: { id: org.f.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    };
    type Pull = { changes: { id: string; record?: Record<string, unknown> }[]; hasMore: boolean; nextCursor: string };
    const jointSees = async () => {
      const d = await ok<Pull>(phone.Joint!, '/mobile/sync/pull?dataset=visits');
      return d.changes.find((x) => x.id === visits.D640)?.record;
    };
    await plan(false);
    try {
      expect((await listed(s.lead!)).D7420).toBe('7420');
      expect(await jointSees()).toMatchObject({ checkInLat: LAT, checkInDistanceM: 640 });
    } finally {
      await plan(null);
    }
    expect((await listed(s.lead!)).D7420).toBe('1000+~');
    expect(await jointSees()).toMatchObject({ checkInLat: null, checkInDistanceM: 700 });
  });
  it('the audit trail never shows a position: list, CSV, the platform view and the support view (P11-C83)', async () => {
    const tenantId = org.f.tenantId;
    const place = { latitude: LAT, longitude: LNG };
    // one entry of each kind that stores a position
    const kinds = [
      {
        action: 'attendance.checked_in',
        entity: 'attendance_day',
        after: {
          checkInLat: LAT,
          checkInLng: LNG,
          checkInAccuracyM: 7,
          checkInGeofence: { result: 'OUTSIDE', distanceM: 640 },
        },
      },
      {
        action: 'attendance.checked_out',
        entity: 'attendance_day',
        before: { checkOutLat: null },
        after: { check_out_lat: LAT, check_out_lng: LNG, check_out_accuracy_m: 9 },
      },
      { action: 'attendance.break_started', entity: 'attendance_day', metadata: { lat: LAT, lng: LNG, accuracyM: 5 } },
      {
        action: 'visit.checked_in',
        entity: 'visit',
        after: { checkInLat: LAT, checkInLng: LNG, checkInDistanceM: 640, radiusResult: 'OUTSIDE', place },
        metadata: { radiusM: 200, events: [{ kind: 'CHECK_IN', location: place }] },
      },
      { action: 'visit.checked_out', entity: 'visit', after: { checkOutLat: LAT, checkOutLng: LNG } },
      { action: 'file.uploaded', entity: 'file', metadata: { exif: { lat: LAT, lng: LNG } } },
    ];
    // a change of the policy: its settings are rules, never places, and stay readable
    const policy = {
      gps: { checkInDistanceLimitM: 1500, stopRadiusM: 50, mode: 'PERIODIC' },
      attendance: { geofenceRadiusM: 150, geofenceAnchor: 'OFFICE' },
      visit: { radiusM: 200 },
    };
    await h.owner.auditLog.create({
      data: {
        tenantId,
        actorUserId: ids.auditor!,
        entity: 'tenant',
        action: 'rpp.policy.org_updated',
        after: { policy },
      },
    });
    for (const k of kinds)
      await h.owner.auditLog.create({
        data: {
          tenantId,
          actorUserId: org.p.Pos!,
          entityId: randomUUID(),
          channel: 'MOBILE',
          ...k,
          action: `rps.${k.action}`,
        },
      });
    const list = await get(s.auditor!, '/admin/audit-logs?action=rps.&pageSize=50').expect(200);
    expect((list.body.data as unknown[]).length).toBe(kinds.length);
    noPlace(list.body);
    const visit = (
      list.body.data as { action: string; after: Record<string, unknown>; metadata: Record<string, unknown> }[]
    ).find((x) => x.action === 'rps.visit.checked_in')!;
    // hidden values are marked, at any depth; a setting with such a name stays
    expect(visit.after).toMatchObject({
      checkInLat: '[hidden]',
      checkInDistanceM: '[hidden]',
      place: { latitude: '[hidden]', longitude: '[hidden]' },
    });
    expect(visit.metadata).toMatchObject({
      radiusM: 200,
      events: [{ kind: 'CHECK_IN', location: { latitude: '[hidden]', longitude: '[hidden]' } }],
    });
    // the result of the radius stays (§4.2d)
    expect(visit.after).toMatchObject({ radiusResult: 'OUTSIDE' });
    const changed = await get(s.auditor!, '/admin/audit-logs?action=rpp.').expect(200);
    expect((changed.body.data as { after: unknown }[])[0]!.after).toEqual({ policy });
    // the file follows the same rule as the screen
    const csv = await get(s.auditor!, '/admin/audit-logs/export.csv?action=rps.').expect(200);
    const text = String(csv.text);
    for (const x of WRITTEN) expect(text).not.toContain(x);
    expect(parseCsv(text).rows.length).toBe(kinds.length);
    expect(text).toContain('[hidden]');
    // the platform: its view of the organization and the support view under a grant
    const sa = await platformLogin(h);
    const support = await platformLogin(h, ['PLATFORM_SUPPORT']);
    const plat = (p: string, who = sa) => h.http().get(`${api}/platform${p}`).set(who.headers);
    const own = await plat(`/tenants/${tenantId}/audit?action=rps.&pageSize=50`).expect(200);
    expect((own.body.data as unknown[]).length).toBe(kinds.length);
    noPlace(own.body);
    await h
      .http()
      .post(`${api}/platform/tenants/${tenantId}/support-access`)
      .set(sa.headers)
      .send({ platformUserId: support.id, durationMinutes: 30, reason: 'Ticket RPS: positions', ticketRef: 'T-RPS' })
      .expect(200);
    const viewed = await plat(`/support/tenants/${tenantId}/audit-logs?pageSize=100`, support).expect(200);
    expect(JSON.stringify(viewed.body)).toContain('rps.visit.checked_in');
    noPlace(viewed.body);
  });
  it('reload: each phone at a slot of its own, the same slot again; work not yet sent is accepted; a page goes on', async () => {
    const config = h.app.get<AppConfig>(APP_CONFIG);
    const spread = config.SYNC_RESHAPE_SPREAD_HOURS;
    const tenantId = org.f.tenantId;
    type Pull = { changes: { id: string }[]; nextCursor: string; hasMore: boolean; resetRequired: boolean };
    const pull = (who: Session, dataset: string, cursor?: string) =>
      ok<Pull>(who, `/mobile/sync/pull?dataset=${dataset}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    /** The cursor of the shape before B6d (an earlier server): the same, without the positions binding */
    const older = (cursor: string, shape = '3') => {
      const payload = JSON.parse(Buffer.from(cursor.split('.')[0]!, 'base64url').toString('utf8')) as { d: string };
      expect(payload.d).toMatch(/\|pos:[^|]+\|shape:4$/);
      return encodeCursor(
        { ...payload, d: payload.d.replace(/\|pos:[^|]+\|shape:4$/, `|shape:${shape}`) } as Parameters<
          typeof encodeCursor
        >[0],
        config.SYNC_CURSOR_SECRET,
      );
    };
    const slot = (n: string) => reloadSlotMs(tenantId, org.p[n]!, spread);
    expect(slot('Pos')).not.toBe(slot('Joint'));
    expect(slot('Pos')).toBe(reloadSlotMs(tenantId, org.p.Pos!, spread));
    const [early, late] = slot('Pos') < slot('Joint') ? ['Pos', 'Joint'] : ['Joint', 'Pos'];
    const fresh = {
      [early]: (await pull(phone[early]!, 'visits')).nextCursor,
      [late]: (await pull(phone[late]!, 'visits')).nextCursor,
    };
    const cursors = { [early]: older(fresh[early]!), [late]: older(fresh[late]!) };
    // a phone of phase 10 (visits shape 2): the same, it reloads at its slot only
    const released = { [early]: older(fresh[early]!, '2'), [late]: older(fresh[late]!, '2') };
    const was = await h.owner.platformSetting.findUnique({ where: { key: RELOAD_SETTING } });
    // the reload began between the two slots: the earlier one is due, the later one not yet
    const since = new Date(Date.now() - Math.round((slot(early) + slot(late)) / 2));
    await h.owner.platformSetting.upsert({
      where: { key: RELOAD_SETTING },
      create: { key: RELOAD_SETTING, value: since.toISOString() },
      update: { value: since.toISOString() },
    });
    try {
      for (let i = 0; i < 2; i++) {
        expect((await pull(phone[early]!, 'visits', cursors[early])).resetRequired).toBe(true);
        expect((await pull(phone[late]!, 'visits', cursors[late])).resetRequired).toBe(false);
        expect((await pull(phone[early]!, 'visits', released[early])).resetRequired).toBe(true);
        expect((await pull(phone[late]!, 'visits', released[late])).resetRequired).toBe(false);
      }
      // a shape the server never gave out is no cursor
      expect((await pull(phone[late]!, 'visits', older(fresh[late]!, '1'))).resetRequired).toBe(true);
      // the reload: a first page and its cursor; an interrupted reload goes on from there and never starts again
      const first = await pull(phone[early]!, 'visits');
      expect(first.resetRequired).toBe(false);
      const next = await pull(phone[early]!, 'visits', first.nextCursor);
      expect(next.resetRequired).toBe(false);
      // what the phone had not sent yet is taken as before: a check-in made offline before the reload
      await h.owner.user.update({
        where: { id: org.p.Pos! },
        data: {
          locationDisclosureAcceptedAt: new Date(),
          locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
        },
      });
      const madeAt = new Date(since.getTime() - 60_000);
      // the organization's day of that moment (IST)
      const today = new Date(madeAt.getTime() + 330 * 60_000).toISOString().slice(0, 10);
      const sent = await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set({ ...phone.Pos!.headers, 'Idempotency-Key': randomUUID() })
        .send({
          operations: [
            syncOp({
              entity: 'attendance',
              op: 'CREATE',
              clientTime: madeAt.toISOString(),
              payload: { date: today, checkInLat: LAT, checkInLng: LNG, checkInAccuracyM: 6 },
            }),
          ],
        });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const [r] = sent.body.data.results as { status: string; serverRecord?: Record<string, unknown> }[];
      expect(r!.status, JSON.stringify(r)).toBe('ACCEPTED');
      // and it comes back to its own phone exact
      expect(r!.serverRecord).toMatchObject({ checkInLat: LAT });
    } finally {
      if (was)
        await h.owner.platformSetting.update({ where: { key: RELOAD_SETTING }, data: { value: was.value as never } });
      else await h.owner.platformSetting.delete({ where: { key: RELOAD_SETTING } });
    }
  });
  // ───────────────────────────── review of B6d (a24b) ─────────────────────────────

  it('visit page: an event of a joint participant is decided by that person, not by the person of the visit', async () => {
    const tenantId = org.f.tenantId;
    const c = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId,
        code: `RPS-J${Date.now() % 100000}`,
        name: 'Joined',
        assignedUserId: ids.lead!,
      },
    });
    const v = await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId,
        customerId: c.id,
        userId: ids.lead!,
        plannedDate: new Date(`${RPT.tue}T00:00:00Z`),
        ...org.f.visitDone,
        source: 'UNPLANNED',
        checkInAt: ist(RPT.tue, '10:00'),
        checkInLat: 18.5,
        checkInLng: 73.8,
      },
    });
    await h.owner.visitEvent.create({
      data: {
        tenantId,
        visitId: v.id,
        kind: 'CHECK_IN',
        at: ist(RPT.tue, '10:00'),
        lat: 18.5,
        lng: 73.8,
        actorUserId: ids.lead!,
      },
    });
    await h.owner.visitEvent.create({
      data: {
        tenantId,
        visitId: v.id,
        kind: 'JOINED',
        at: ist(RPT.tue, '10:05'),
        lat: LAT,
        lng: LNG,
        accuracyM: 7,
        actorUserId: org.p.Pos!,
      },
    });
    type Detail = { checkInLat: number | null; events: { kind: string; lat: number | null }[]; positionsHidden?: true };
    const logs = () =>
      h.owner.locationAccessAudit.findMany({
        where: { tenantId, actorUserId: { in: [ids.lead!, ids.mgr!] }, kind: 'VISIT_DETAIL' },
      });
    // rows of before, by id: the table has no order to rely on, so only the rows that are new are compared
    const before = new Set((await logs()).map((x) => x.id));
    // the lead's own visit: own places exact, the participant's not
    const lead = await get(s.lead!, `/admin/visits/${v.id}`).expect(200);
    noPlace(lead.body);
    const d = lead.body.data as Detail;
    expect(d.checkInLat).toBe(18.5);
    expect(d.events.find((e) => e.kind === 'CHECK_IN')!.lat).toBe(18.5);
    expect(d.events.find((e) => e.kind === 'JOINED')!.lat).toBeNull();
    expect(d.positionsHidden).toBe(true);
    // mgr follows both: both exact, and the location log names each person shown
    const m = await ok<Detail>(s.mgr!, `/admin/visits/${v.id}`);
    expect(m.events.find((e) => e.kind === 'JOINED')!.lat).toBe(LAT);
    const after = (await logs()).filter((x) => !before.has(x.id));
    const mgrRows = after.filter((x) => x.actorUserId === ids.mgr);
    expect(mgrRows.map((x) => x.subjectUserId).sort()).toEqual([ids.lead!, org.p.Pos!].sort());
    // the lead: a row for the lead's own places only, none for the participant
    expect(after.filter((x) => x.actorUserId === ids.lead).map((x) => x.subjectUserId)).toEqual([ids.lead!]);
    // and no other rows than these
    expect(after).toHaveLength(mgrRows.length + 1);
  });

  it('form answers of a visit: the place only for who may follow the person, on every route that gives them out', async () => {
    const o = h.owner;
    const { tenantId, f } = org;
    const form = await o.formDefinition.create({
      data: {
        tenantId,
        key: 'rps_visit',
        labels: { en: 'Visit' },
        purpose: 'visit',
        status: 'ACTIVE' as never,
        publishedVersion: 1,
      },
    });
    const sub = await o.formSubmission.create({
      data: {
        tenantId,
        formKey: form.key,
        formVersion: 1,
        entityKey: 'visit',
        recordId: visits.D640!,
        data: { place: { lat: LAT, lng: LNG, accuracy: 5 }, shelf: 'low', rows: [{ at: { lat: LAT, lng: LNG } }] },
        submittedBy: org.p.Pos!,
        operationId: randomUUID(),
      },
    });
    await o.visit.update({ where: { id: visits.D640! }, data: { formSubmissionId: sub.id } });
    const who: Record<string, WebSession> = {};
    for (const [k, mobile, extra] of [
      ['lead', '9000008398', []],
      ['mgr', '9000008399', ['gps.timeline.view']],
    ] as const) {
      await addFixViewer(h, f, {
        name: `Forms ${k}`,
        mobile,
        places: [],
        grants: [{ scope: 'ORG', keys: [...KEYS, 'form.submission.view', ...extra] }],
      });
      who[k] = await webLogin(h, f.T.code, mobile, DEMO_PASSWORD);
    }
    type Sub = { id: string; data: Record<string, unknown>; positionsHidden?: true };
    const one = await get(who.lead!, `/forms/submissions/${sub.id}`).expect(200);
    noPlace(one.body);
    expect(one.body.data).toMatchObject({
      positionsHidden: true,
      data: { place: null, shelf: 'low', rows: [{ at: null }] },
    });
    noEmptyPlace(one.body);
    const all = await get(who.lead!, `/forms/${form.key}/submissions`).expect(200);
    noPlace(all.body);
    noEmptyPlace(all.body);
    expect((all.body.data as Sub[]).find((x) => x.id === sub.id)!.positionsHidden).toBe(true);
    const page = await get(who.lead!, `/admin/visits/${visits.D640}`).expect(200);
    noPlace(page.body);
    noEmptyPlace((page.body.data as { form: unknown }).form);
    // with the key: exact
    const exact = await ok<Sub>(who.mgr!, `/forms/submissions/${sub.id}`);
    expect(exact.data).toMatchObject({ place: { lat: LAT, lng: LNG } });
    expect(exact.positionsHidden).toBeUndefined();
    await o.visit.update({ where: { id: visits.D640! }, data: { formSubmissionId: null } });
  });

  it('photos: copies made outside the transaction, a few at a time; 50 in a list with a slow store; eight at once', async () => {
    const st = h.app.get(FileStorageAdapter);
    const tenantId = org.f.tenantId;
    const add = async (body: Buffer, type: string, parent: string, purpose: string) => {
      const id = randomUUID();
      const key = `t/${tenantId}/2026/12/${id}`;
      await st.put(key, body, 'image/jpeg');
      await h.owner.fileMetadata.create({
        data: {
          id,
          tenantId,
          purpose,
          ownerUserId: org.p.Pos!,
          parentType: type,
          parentId: parent,
          storageKey: key,
          mime: 'image/jpeg',
          sizeBytes: BigInt(body.length),
          sha256: sha256(body),
          fileName: 'a.jpg',
          status: 'READY',
          scanStatus: 'CLEAN',
          completedAt: new Date(),
          exif: { takenAt: null, lat: LAT, lng: LNG },
        },
      });
      return { id, key };
    };
    const bytes = async (url: string) =>
      (
        (
          await h
            .http()
            .get(new URL(url).pathname)
            .buffer(true)
            .parse((res, done) => {
              const p: Buffer[] = [];
              res.on('data', (c: Buffer) => p.push(c));
              res.on('end', () => done(null, Buffer.concat(p)));
            })
        ).body as Buffer
      ).length;
    // eight requests at once for a 9 MB photo: each gets the whole copy
    const big = Buffer.concat([
      jpegWithExif().subarray(0, -2),
      Buffer.from([0xff, 0xda, 0, 2]),
      Buffer.alloc(9 * 1048576, 0x55),
      Buffer.from([0xff, 0xd9]),
    ]);
    const b = await add(big, 'visit', visits.D640!, 'VISIT_PHOTO');
    const got = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const r = await h
          .http()
          .post(`${api}/files/${b.id}/presign-download`)
          .set({ ...s.lead!.headers, 'Idempotency-Key': randomUUID() });
        return r.status === 200 ? await bytes(r.body.data.url as string) : r.status;
      }),
    );
    expect(got).toEqual(Array.from({ length: 8 }, () => big.length));
    expect((await st.read(b.key))!.equals(big)).toBe(true);
    // fifty photos of a customer, a store that needs 0.2 s to read and 0.3 s to write
    const small = jpegWithExif();
    const cust = ids.D640!;
    for (let i = 0; i < 50; i++) await add(small, 'customer', cust, 'CUSTOMER_PHOTO');
    const read = st.read.bind(st);
    const put = st.put.bind(st);
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    st.read = async (k: string) => {
      await wait(200);
      return read(k);
    };
    st.put = async (k: string, x: Buffer, m: string) => {
      await wait(300);
      return put(k, x, m);
    };
    // the customer is the joint participant's for this request (no key for places)
    await h.owner.customer.update({ where: { id: cust }, data: { assignedUserId: org.p.Joint! } });
    try {
      const r = await get(phone.Joint!, `/mobile/customers/${cust}/photos`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const items = r.body.data.items as { positionRemoved?: true; downloadUrl: string | null }[];
      expect(items.length).toBe(50);
      expect(items.every((x) => x.positionRemoved && x.downloadUrl)).toBe(true);
    } finally {
      st.read = read;
      st.put = put;
      await h.owner.customer.update({ where: { id: cust }, data: { assignedUserId: org.p.Pos! } });
    }
  }, 120_000);
  it('the answers of the push to a joint participant never carry the place of the person of the visit', async () => {
    const o = h.owner;
    const { tenantId, f } = org;
    const role = await o.role.create({
      data: {
        tenantId,
        key: 'RPS_JOINT',
        name: 'Rps joint',
        status: 'ACTIVE',
        dataScope: 'ORG',
        permissionKeys: [
          'visit.joint.create',
          'mobile.visit.edit',
          'mobile.visit.create',
          'visit.record.create',
          'customer.record.view',
          'visit.unplanned.create',
        ],
        calculatedChannel: 'BOTH',
        confirmedChannel: 'BOTH',
      } as never,
    });
    await o.userRole.create({ data: { tenantId, userId: org.p.Joint!, roleId: role.id } });
    await o.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
    await o.user.update({
      where: { id: org.p.Joint! },
      data: {
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    const wf = await o.$queryRaw<{ code: string; version: number }[]>`
      SELECT s->>'code' AS code, wd.version FROM workflow_definitions wd, jsonb_array_elements(wd.definition->'states') s
       WHERE wd.tenant_id = ${tenantId}::uuid AND wd.key = 'visit' AND wd.is_published AND s->>'category' = 'IN_PROGRESS'`;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const v = await o.visit.create({
      data: {
        id: randomUUID(),
        tenantId,
        customerId: ids.D640!,
        userId: org.p.Pos!,
        plannedDate: new Date(`${today}T00:00:00Z`),
        ...f.visitDone,
        status: wf[0]!.code,
        workflowVersion: wf[0]!.version,
        source: 'UNPLANNED',
        checkInAt: new Date(),
        checkInDistanceM: 640,
        radiusResult: 'OUTSIDE',
        checkInLat: LAT,
        checkInLng: LNG,
        checkInAccuracyM: 7,
      } as never,
    });
    const send = async (x: object) => {
      const r = await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set(phone.Joint!.headers)
        .send({ operations: [x] });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      noPlace(r.body);
      return r.body.data.results[0] as { status: string; serverRecord?: { checkInDistanceM?: number } };
    };
    const op = (x: object) => ({
      operationId: randomUUID(),
      entity: 'visit',
      entityId: v.id,
      op: 'ACTION',
      clientTime: new Date().toISOString(),
      baseVersion: 1,
      payload: {},
      ...x,
    });
    const join = op({ action: 'join' });
    const answers = [
      await send(join),
      await send(join),
      await send({ ...join, payload: { lat: 18.5, lng: 73.8 } }),
      await send({ ...join, entity: 'customer', op: 'UPDATE', action: null, entityId: ids.D640! }),
      await send({ ...join, entity: 'attendance', op: 'CREATE', action: null }),
      await send(op({ op: 'UPDATE', payload: { notes: 'x' }, baseVersion: 0 })),
    ];
    // a distance in an answer is the limited one
    for (const a of answers)
      if (a.serverRecord?.checkInDistanceM !== undefined) expect(a.serverRecord.checkInDistanceM).toBe(700);
  });
  it("tasks and claims (P11-B179): a place filled in is its owner's; others see that there is one, not which", async () => {
    const o = h.owner;
    const { tenantId, f } = org;
    const place = { lat: LAT, lng: LNG, accuracy: 6 };
    const state = async (key: string, initial: boolean) => {
      const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
      const st = (w.definition as { states: { code: string; initial?: boolean; category?: string }[] }).states;
      // a claim others may see is past its draft (drafts are private)
      const pick = initial ? st.find((x) => x.initial) : st.find((x) => !x.initial && x.category === 'IN_PROGRESS');
      return { code: (pick ?? st.find((x) => !x.initial) ?? st[0]!).code, version: w.version };
    };
    const tw = await state('task', true);
    const cw = await state('expense_claim', false);
    const taskId = randomUUID();
    await o.task.create({
      data: {
        id: taskId,
        tenantId,
        batchId: randomUUID(),
        title: 'Shelf check',
        categoryCode: 'GENERAL',
        dueAt: new Date(Date.now() + 86_400_000),
        assigneeUserId: org.p.Pos!,
        assignedByUserId: ids.mgr!,
        status: tw.code,
        workflowVersion: tw.version,
        customData: { site: place, shelf: 'low' },
      } as never,
    });
    await o.taskHistory.create({
      data: {
        tenantId,
        taskId,
        kind: 'TRANSITION',
        action: 'start',
        actorUserId: org.p.Pos!,
        source: 'MOBILE',
        evidence: { fileIds: [], lat: LAT, lng: LNG, accuracyM: 6 },
      } as never,
    });
    const claimId = randomUUID();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    await o.expenseClaim.create({
      data: {
        id: claimId,
        tenantId,
        number: `RPS-${Date.now() % 1_000_000}`,
        userId: org.p.Pos!,
        periodFrom: new Date(`${today}T00:00:00Z`),
        periodTo: new Date(`${today}T00:00:00Z`),
        status: cw.code,
        workflowVersion: cw.version,
        currency: 'INR',
        customData: { from: place },
      } as never,
    });
    await o.expenseItem.create({
      data: {
        tenantId,
        claimId,
        typeCode: 'TRAVEL',
        date: new Date(`${today}T00:00:00Z`),
        amount: 120,
        distanceKm: 12,
        customData: { to: place },
      } as never,
    });
    const who: Record<string, WebSession> = {};
    const vid: Record<string, string> = {};
    const keys = ['task.record.view', 'exp.claim.view', 'exp.claim.approve', 'exp.claim.export'];
    for (const [k, mobile, extra] of [
      ['lead', '9000008396', []],
      ['mgr', '9000008397', ['gps.timeline.view']],
    ] as const) {
      vid[k] = await addFixViewer(h, f, {
        name: `Owned ${k}`,
        mobile,
        places: [],
        grants: [{ scope: 'ORG', keys: [...KEYS, ...keys, ...extra] }],
      });
      who[k] = await webLogin(h, f.T.code, mobile, DEMO_PASSWORD);
    }
    type Task = {
      customData: { site: unknown; shelf: string };
      history: { evidence: unknown }[];
      positionsHidden?: true;
    };
    type Claim = {
      id: string;
      customData: { from: unknown };
      items: { customData: { to: unknown }; distanceKm: number | null }[];
      positionsHidden?: true;
    };
    // detail of the task: the place is there, but not which
    const t = await get(who.lead!, `/admin/tasks/${taskId}`);
    expect(t.status, JSON.stringify(t.body)).toBe(200);
    noPlace(t.body);
    const td = t.body.data as Task;
    expect(td.positionsHidden).toBe(true);
    expect(td.customData).toEqual({ site: null, shelf: 'low' });
    noEmptyPlace(t.body);
    expect(td.history[0]!.evidence).toMatchObject({ lat: null, lng: null });
    const logs = (actor: string) =>
      o.locationAccessAudit.count({ where: { tenantId, actorUserId: actor, kind: 'FORM_ANSWER' } });
    const mgrLogs = await logs(vid.mgr!);
    const tm = await ok<Task>(who.mgr!, `/admin/tasks/${taskId}`);
    expect(tm.customData.site).toEqual(place);
    expect(tm.positionsHidden).toBeUndefined();
    // exact places of other people: one row of the location log for each, as for form answers (P11-B179): the
    // creator's custom fields and Pos's step evidence
    expect(await logs(vid.mgr!)).toBe(mgrLogs + 2);
    // the custom fields are the creator's (review of B6d): the creator sees them exact without the key, unlogged
    await o.task.update({ where: { id: taskId }, data: { assignedByUserId: vid.lead! } });
    const byLead = await ok<Task>(who.lead!, `/admin/tasks/${taskId}`);
    expect(byLead.customData.site).toEqual(place);
    expect(await logs(vid.lead!)).toBe(0);
    // reassigned: whoever follows only the assignee (Pos's own team) doesn't see a place another person entered
    const node = await o.nodeUserAssignment.findFirstOrThrow({
      where: { tenantId, userId: org.p.Pos!, treeKey: 'ORG_REPORTING' },
    });
    await addFixViewer(h, f, {
      name: 'Owned team',
      mobile: '9000008390',
      places: [['ORG_REPORTING', node.nodeId]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys: [...KEYS, 'gps.timeline.view', ...keys] }],
    });
    const team = await webLogin(h, f.T.code, '9000008390', DEMO_PASSWORD);
    await o.task.update({ where: { id: taskId }, data: { assignedByUserId: org.p.Joint! } });
    const byJoint = await get(team, `/admin/tasks/${taskId}`);
    expect(byJoint.status, JSON.stringify(byJoint.body)).toBe(200);
    expect((byJoint.body.data as Task).customData).toEqual({ site: null, shelf: 'low' });
    expect((byJoint.body.data as Task).positionsHidden).toBe(true);
    noEmptyPlace(byJoint.body);
    // and the step evidence of Pos stays exact for Pos's team
    expect((byJoint.body.data as Task).history[0]!.evidence).toMatchObject({ lat: LAT, lng: LNG });
    await o.task.update({ where: { id: taskId }, data: { assignedByUserId: ids.mgr! } });
    // the list of tasks carries no custom data
    noPlace((await get(who.lead!, '/admin/tasks?pageSize=100').expect(200)).body);
    // claims: list and detail, the distance of the item stays (it is no place)
    const list = await get(who.lead!, '/admin/expense-claims?pageSize=100');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    noPlace(list.body);
    const c = await get(who.lead!, `/admin/expense-claims/${claimId}`).expect(200);
    noPlace(c.body);
    const cd = c.body.data as Claim;
    expect(cd.positionsHidden).toBe(true);
    expect(cd.customData.from).toBeNull();
    expect(cd.items[0]!.customData.to).toBeNull();
    noEmptyPlace(c.body);
    noEmptyPlace(list.body);
    expect(cd.items[0]!.distanceKm).toBe(12);
    const before = await logs(vid.mgr!);
    const cm = await ok<Claim>(who.mgr!, `/admin/expense-claims/${claimId}`);
    expect(cm.customData.from).toEqual(place);
    expect(await logs(vid.mgr!)).toBe(before + 1);
    // the export of claims never had custom data: still no place in it
    const ex = await h
      .http()
      .post(`${api}/admin/expense-exports`)
      .set({ ...who.lead!.headers, 'Idempotency-Key': randomUUID() })
      .send({ from: today, to: today, status: cw.code, profile: 'ACCOUNTING', includeExported: true });
    expect([200, 403], JSON.stringify(ex.body)).toContain(ex.status);
    noPlace(ex.body);
    if (ex.status === 200) {
      const job = await o.fileMetadata.findFirst({
        where: { tenantId, parentType: 'export_job' },
        orderBy: { createdAt: 'desc' },
      });
      const body = job ? await h.app.get(FileStorageAdapter).read(job.storageKey) : null;
      for (const w of WRITTEN) expect(body?.toString('utf8') ?? '').not.toContain(w);
    }
    // the owner's phone: exact on the pull and in the answer of its own push
    const pulled = async (dataset: string) =>
      (
        await ok<{ changes: { id: string; record?: Record<string, unknown> }[] }>(
          phone.Pos!,
          `/mobile/sync/pull?dataset=${dataset}`,
        )
      ).changes;
    expect((await pulled('tasks')).find((x) => x.id === taskId)?.record).toMatchObject({ customData: { site: place } });
    expect((await pulled('expenses')).find((x) => x.id === claimId)?.record).toMatchObject({
      customData: { from: place },
    });
    const push = async (who: Session, x: object) => {
      const r = await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set(who.headers)
        .send({ operations: [x] });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body as { data: { results: { status: string; serverRecord?: Record<string, unknown> }[] } };
    };
    const note = {
      operationId: randomUUID(),
      entity: 'task',
      entityId: taskId,
      op: 'UPDATE',
      clientTime: new Date().toISOString(),
      baseVersion: 1,
      payload: { progressNote: 'half done' },
    };
    const mine = (await push(phone.Pos!, note)).data.results[0]!;
    expect(mine.status, JSON.stringify(mine)).toBe('ACCEPTED');
    expect(mine.serverRecord).toMatchObject({ customData: { site: place } });
    // somebody else's phone gets neither the task nor its place
    const other = await push(phone.Joint!, { ...note, operationId: randomUUID(), baseVersion: 2 });
    noPlace(other);
    expect(other.data.results[0]!.status).not.toBe('ACCEPTED');
  });
  it("an expense item's own fields: nothing taken from the request (web of the phone and push); text coordinates hidden", async () => {
    const o = h.owner;
    const { tenantId } = org;
    const [type] = await o.$queryRaw<{ code: string }[]>`
      SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.tenant_id = ${tenantId}::uuid AND l.key = 'expense_type' AND v.active ORDER BY v.code LIMIT 1`;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    // coordinates as a list, as text and in a sentence: none of it is kept
    const sent = { at: [LAT, LNG], g: { lat: String(LAT), lng: String(LNG) }, note: `${LAT}, ${LNG}` };
    const claim = (title: string, items: object[]) => ({ title, periodFrom: today, periodTo: today, items });
    const item = (id: string, customData: object) => ({
      id,
      typeCode: type!.code,
      date: today,
      amount: 10,
      customData,
    });
    const stored = async (id: string) =>
      (await o.expenseItem.findUniqueOrThrow({ where: { id }, select: { customData: true } })).customData;
    // HTTP of the phone: saved, the item has no fields of its own
    const a = randomUUID();
    const byHttp = await h
      .http()
      .post(`${api}/mobile/expense-claims`)
      .set({ ...phone.Pos!.headers, 'Idempotency-Key': randomUUID() })
      .send(claim('item http', [item(a, sent)]));
    expect(byHttp.status, JSON.stringify(byHttp.body)).toBeLessThan(300);
    expect(await stored(a)).toEqual({});
    noPlace(byHttp.body);
    // push: accepted (a waiting claim never gets stuck on it), the same
    const b = randomUUID();
    const pushed = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(phone.Pos!.headers)
      .send({
        operations: [
          {
            operationId: randomUUID(),
            entity: 'expense_claim',
            entityId: randomUUID(),
            op: 'CREATE',
            clientTime: new Date().toISOString(),
            baseVersion: null,
            payload: claim('item push', [item(b, sent)]),
          },
        ],
      });
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
    expect((pushed.body as { data: { results: { status: string }[] } }).data.results[0]!.status).toBe('ACCEPTED');
    expect(await stored(b)).toEqual({});
    noPlace(pushed.body);
    // an item that already has fields keeps them on a save that sends others; a new item beside it has none
    const id = (byHttp.body as { data: { id: string; version: number } }).data.id;
    await o.expenseItem.update({ where: { id: a }, data: { customData: { kept: 'yes' } } });
    const { version } = await o.expenseClaim.findUniqueOrThrow({ where: { id }, select: { version: true } });
    const c = randomUUID();
    const again = await h
      .http()
      .put(`${api}/mobile/expense-claims/${id}`)
      .set({ ...phone.Pos!.headers, 'Idempotency-Key': randomUUID() })
      .send({ ...claim('item http', [item(a, sent), item(c, sent)]), version });
    expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
    expect(await stored(a)).toEqual({ kept: 'yes' });
    expect(await stored(c)).toEqual({});
    // rows stored before: coordinates as text or a list under a position name are hidden from whoever may not see them
    await o.expenseItem.update({
      where: { id: a },
      data: { customData: { lat: String(LAT), lng: [LNG], kept: 'yes' } },
    });
    // past its draft, so that others may see it (drafts are private)
    const w = await o.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'expense_claim', isPublished: true },
    });
    const st = (w.definition as { states: { code: string; initial?: boolean; category?: string }[] }).states;
    const open = st.find((x) => !x.initial && x.category === 'IN_PROGRESS') ?? st.find((x) => !x.initial)!;
    await o.expenseClaim.update({ where: { id }, data: { status: open.code } });
    // the viewer of the test before: claims of the whole organization, without gps.timeline.view
    const lead = await webLogin(h, org.f.T.code, '9000008396', DEMO_PASSWORD);
    const seen = await get(lead, `/admin/expense-claims/${id}`);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    noPlace(seen.body);
    const d = seen.body.data as { items: { id: string; customData: unknown }[]; positionsHidden?: true };
    expect(d.items.find((x) => x.id === a)!.customData).toEqual({ lat: null, lng: null, kept: 'yes' });
    expect(d.positionsHidden).toBe(true);
  });

  it('second review: a photo deleted while its copy is made leaves no copy and no link', async () => {
    const st = h.app.get(FileStorageAdapter);
    const id = await upload(jpegWithExif());
    const f = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id } });
    const read = st.read.bind(st);
    st.read = async (k: string) => {
      const x = await read(k);
      // meanwhile the file is deleted, and the daily purge has already run
      await h.owner.fileMetadata.update({ where: { id }, data: { deletedAt: new Date(), purgedAt: new Date() } });
      await st.delete(f.storageKey);
      return x;
    };
    try {
      const r = await h
        .http()
        .post(`${api}/files/${id}/presign-download`)
        .set({ ...s.lead!.headers, 'Idempotency-Key': randomUUID() });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
      expect(await st.head(`${f.storageKey}.noposition`)).toBeFalsy();
    } finally {
      st.read = read;
    }
  });

  it('second review: the form on a visit page is of the person who filled it in; form routes log exact places shown', async () => {
    const o = h.owner;
    const { tenantId } = org;
    await o.formDefinition.upsert({
      where: { tenantId_key: { tenantId, key: 'rps_joint' } },
      create: {
        tenantId,
        key: 'rps_joint',
        labels: { en: 'Joint' },
        purpose: 'visit',
        status: 'ACTIVE' as never,
        publishedVersion: 1,
      },
      update: {},
    });
    const sub = await o.formSubmission.create({
      data: {
        tenantId,
        formKey: 'rps_joint',
        formVersion: 1,
        entityKey: 'visit',
        recordId: visits.D640!,
        data: { place: { lat: LAT, lng: LNG } },
        submittedBy: org.p.Joint!,
        operationId: randomUUID(),
      },
    });
    await o.visit.update({ where: { id: visits.D640! }, data: { formSubmissionId: sub.id } });
    try {
      // follows Pos (the person of the visit) with the key, but not Joint
      const node = await o.nodeUserAssignment.findFirstOrThrow({
        where: { tenantId, userId: org.p.Pos!, treeKey: 'ORG_REPORTING' },
      });
      await addFixViewer(h, org.f, {
        name: 'Own team',
        mobile: '9000008394',
        places: [['ORG_REPORTING', node.nodeId]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: [...KEYS, 'gps.timeline.view', 'form.submission.view'] }],
      });
      const team = await webLogin(h, org.f.T.code, '9000008394', DEMO_PASSWORD);
      const page = await get(team, `/admin/visits/${visits.D640}`);
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      const d = page.body.data as {
        checkInLat: number | null;
        form: { values: unknown } | null;
        positionsHidden?: true;
      };
      expect(d.checkInLat).not.toBeNull(); // Pos is followed
      expect(d.form!.values).toEqual({ place: null });
      noEmptyPlace(d.form);
      expect(d.positionsHidden).toBe(true);
      // the form routes: exact for who follows Joint, with one row of the location log
      const mgr = await webLogin(h, org.f.T.code, '9000008399', DEMO_PASSWORD);
      const logs = () =>
        o.locationAccessAudit.findMany({ where: { tenantId, kind: 'FORM_ANSWER', subjectUserId: org.p.Joint! } });
      const before = (await logs()).length;
      const one = await ok<{ data: unknown }>(mgr, `/forms/submissions/${sub.id}`);
      expect(one.data).toEqual({ place: { lat: LAT, lng: LNG } });
      expect((await logs()).length).toBe(before + 1);
      // the visit page of the same viewer logs the form's person as well
      const pageLogs = () =>
        o.locationAccessAudit.findMany({ where: { tenantId, kind: 'VISIT_DETAIL', subjectUserId: org.p.Joint! } });
      const b2 = (await pageLogs()).length;
      await get(s.mgr!, `/admin/visits/${visits.D640}`).expect(200);
      expect((await pageLogs()).length).toBe(b2 + 1);
    } finally {
      await o.visit.update({ where: { id: visits.D640! }, data: { formSubmissionId: null } });
    }
  });
  it('an approval of a record with a place: the approver who may not follow the person sees null and positionsHidden', async () => {
    const o = h.owner;
    const { tenantId, f } = org;
    const rule = await o.approvalRuleVersion.findFirstOrThrow({ where: { tenantId }, orderBy: { version: 'desc' } });
    const place = { lat: LAT, lng: LNG, accuracy: 5 };
    const req = await o.approvalRequest.create({
      data: {
        tenantId,
        ruleKey: rule.ruleKey,
        ruleVersion: rule.version,
        entityKey: 'expense_claim',
        recordId: randomUUID(),
        recordVersion: 1,
        action: 'submit',
        requesterUserId: org.p.Pos!,
        ownerUserId: org.p.Pos!,
        stepCount: 1,
        status: 'APPROVED',
        recordSnapshot: {
          title: 'Claim',
          entityVersion: 1,
          // a place field, one in a repeated group, and a single number field
          data: {
            from: place,
            stops: [
              { at: place, note: 'shop' },
              { at: null, note: 'none' },
            ],
            amount: 120,
            stopLat: LAT,
          },
        },
      } as never,
    });
    const step = await o.approvalStep.create({
      data: { tenantId, requestId: req.id, stepIndex: 0, mode: 'ANY', status: 'APPROVED' } as never,
    });
    const viewers: [string, string, string[]][] = [
      ['lead', '9000008392', []],
      ['mgr', '9000008393', ['gps.timeline.view']],
    ];
    const who: Record<string, WebSession> = {};
    const ids2: Record<string, string> = {};
    for (const [k, mobile, extra] of viewers) {
      const id = (ids2[k] = await addFixViewer(h, f, {
        name: `Approver ${k}`,
        mobile,
        places: [],
        grants: [{ scope: 'ORG', keys: [...KEYS, 'approval.inbox.view', ...extra] }],
      }));
      await o.approvalStepApprover.create({
        data: {
          tenantId,
          requestId: req.id,
          stepId: step.id,
          userId: id,
          via: 'ROUTE',
          reason: 'test',
          status: 'APPROVED',
        } as never,
      });
      who[k] = await webLogin(h, f.T.code, mobile, DEMO_PASSWORD);
    }
    type Rec = { record: { dataSource: string; data: Record<string, unknown>; positionsHidden?: true } };
    const lead = await get(who.lead!, `/approvals/requests/${req.id}`);
    expect(lead.status, JSON.stringify(lead.body)).toBe(200);
    noPlace(lead.body);
    noEmptyPlace(lead.body);
    const r = (lead.body.data as Rec).record;
    expect(r.dataSource).toBe('SNAPSHOT');
    expect(r.data).toEqual({
      from: null,
      stops: [
        { at: null, note: 'shop' },
        { at: null, note: 'none' },
      ],
      amount: 120,
      stopLat: null,
    });
    expect(r.positionsHidden).toBe(true);
    const logs = (kind: string) =>
      o.locationAccessAudit.findMany({ where: { tenantId, kind, actorUserId: { in: Object.values(ids2) } } });
    const before = new Set((await logs('FORM_ANSWER')).map((x) => x.id));
    const mgr = await ok<Rec>(who.mgr!, `/approvals/requests/${req.id}`);
    expect(mgr.record.data.from).toEqual(place);
    expect(mgr.record.positionsHidden).toBeUndefined();
    // the exact place of another person was shown: one row of the location log (P11-B179), none for the lead
    const added = (await logs('FORM_ANSWER')).filter((x) => !before.has(x.id));
    expect(added.map((x) => [x.actorUserId, x.subjectUserId])).toEqual([[ids2.mgr, org.p.Pos]]);
  });
});
