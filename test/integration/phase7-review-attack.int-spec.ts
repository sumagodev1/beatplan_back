/**
 * Phase 7 review fixes — the tenant-security auditor's attack specs (PHASE7_SECURITY_AUDIT.md), made permanent. Every
 * assertion is the SECURE behaviour (§11.8).
 */
import { randomUUID } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { ImportRunner } from '../../src/imports/import-runner.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const api = '/api/v1';
type S = { headers: Record<string, string> };

describeDb('Phase 7 review — auditor attack regressions (§11.8)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let bAdmin: WebSession;
  let manager: WebSession;
  let field: Session;
  let hidden: { id: string; code: string; phone: string; name: string };
  const req = (m: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, s: S, body?: unknown) => {
    const r = h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body === undefined ? r : r.send(body as object);
  };
  const idle = () => h.app.get(ImportRunner).idle();
  const upload = (s: S, kind: string, csv: string, q = '') =>
    h
      .http()
      .post(`${api}/admin/imports/${kind}?fileName=a.csv${q}`)
      .set(s.headers)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from(csv));

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'RA7');
    B = await seedTestTenant(h, 'RA7B');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    bAdmin = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    // a customer outside the manager's subtree (assigned to the admin, no territory)
    const c = await req('post', '/admin/customers', admin, {
      name: 'Zebra Secret Distributors',
      phone: '9000011111',
      taxId: '27ABCDE1234F1Z5',
      assignedUserId: A.adminId,
      territoryNodeId: null,
      lat: 18.5,
      lng: 73.8,
      reason: 'audit',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    hidden = { id: c.body.data.id, code: c.body.data.code, phone: '9000011111', name: 'Zebra Secret Distributors' };
  });
  afterAll(async () => h.close());

  it('A vs B: Phase 7 id-routes refuse the other organization; lists / lookups / writes never cross', async () => {
    const emp = A.userId;
    const cust = A.customerIds[0]!;
    const team = (await req('post', '/admin/teams', admin, { code: 'T1', name: 'Team 1', reason: 'x' }).expect(200))
      .body.data;
    const cal = (await req('get', '/admin/calendars', admin).expect(200)).body.data[0];
    const beat = (await req('post', '/admin/beats', admin, { name: 'Beat A', reason: 'x' }).expect(200)).body.data;
    const gf = (
      await req('post', '/admin/geofences', admin, {
        code: 'G1',
        name: 'G1',
        shape: 'CIRCLE',
        centerLat: 19.99,
        centerLng: 73.79,
        radiusM: 100,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const up = await upload(admin, 'customer', 'customer_code,name,email\nNEW-1,=HYPERLINK("http://evil"),bad-mail\n');
    expect(up.status, JSON.stringify(up.body)).toBe(202);
    const jobId = up.body.data.id as string;
    await idle();
    const terr = Object.values(A.nodeIds.TERRITORY ?? {})[0];
    const probes: [string, string, unknown?][] = [
      ['get', `/admin/employees/${emp}`],
      ['get', `/admin/employees/${emp}/dependents`],
      ['get', `/admin/employees/${emp}/history`],
      ['get', `/admin/employees/${emp}/calendar`],
      ['post', `/admin/employees/${emp}/transfer/preview`, { teamId: null, reason: 'x' }],
      ['post', `/admin/employees/${emp}/exit`, { kind: 'DEACTIVATE', reason: 'x' }],
      ['get', `/admin/customers/${cust}`],
      ['get', `/admin/customers/${cust}/360`],
      ['get', `/admin/customers/${cust}/history`],
      ['patch', `/admin/customers/${cust}`, { name: 'x', version: 1 }],
      ['post', '/admin/customers/reassign/preview', { customerIds: [cust], assignedUserId: null }],
      ['get', `/admin/teams/${team.id}`],
      ['get', `/admin/calendars/${cal.id}`],
      ['get', `/admin/beats/${beat.id}`],
      ['get', `/admin/geofences/${gf.id}`],
      ['get', `/admin/imports/${jobId}`],
      ['get', `/admin/imports/${jobId}/rows`],
      ['get', `/admin/imports/${jobId}/errors.csv`],
      ['post', `/admin/imports/${jobId}/commit`, {}],
      ...(terr ? ([['get', `/admin/territories/${terr}/boundary/history`]] as [string, string][]) : []),
    ];
    for (const [m, path, body] of probes) {
      const r = await req(m as 'get', path, bAdmin, body);
      expect([400, 403, 404], `${m} ${path} → ${r.status}`).toContain(r.status);
    }
    const dup = await req('post', '/admin/customers/duplicates/check', bAdmin, {
      name: 'x',
      phone: hidden.phone,
      code: hidden.code,
    }).expect(200);
    expect(JSON.stringify(dup.body)).not.toContain(hidden.id);
    expect(dup.body.data.hiddenMatches).toBe(0);
    expect((await req('get', '/admin/customers?search=Zebra', bAdmin).expect(200)).body.data).toHaveLength(0);
    expect(JSON.stringify((await req('get', '/admin/imports', bAdmin).expect(200)).body)).not.toContain(jobId);
    // B writes referencing A ids
    const bg = await req('post', '/admin/geofences', bAdmin, {
      code: 'GX',
      name: 'x',
      shape: 'CIRCLE',
      centerLat: 1,
      centerLng: 1,
      radiusM: 100,
      customerId: cust,
      reason: 'x',
    });
    expect(bg.status).toBe(400);
    expect((await req('post', '/admin/beats', bAdmin, { name: 'x', customerIds: [cust], reason: 'x' })).status).toBe(
      400,
    );
    expect(
      (await req('post', '/admin/teams', bAdmin, { code: 'TX', name: 'x', leadUserId: A.userId, reason: 'x' })).status,
    ).toBe(400);
    // CSV formula injection neutralised in the error report
    const csv = await req('get', `/admin/imports/${jobId}/errors.csv`, admin).expect(200);
    expect(csv.text).not.toMatch(/(^|,)=HYPERLINK/m);
  });

  it('H1: the duplicate check is gated, redacts out-of-scope candidates and keeps matchedOn', async () => {
    // the manager template holds neither customer.record.create nor .edit → 403 (a create / edit aid, not a search)
    await req('post', '/admin/customers/duplicates/check', manager, { name: hidden.name, phone: hidden.phone }).expect(
      403,
    );
    await grantToRole(h, A.tenantId, 'MANAGER', ['customer.record.create']);
    manager = await webLogin(h, A.code, '9876543211');
    for (const probe of [{ code: hidden.code }, { phone: hidden.phone }, { taxId: '27abcde1234f1z5' }]) {
      const r = await req('post', '/admin/customers/duplicates/check', manager, {
        name: hidden.name,
        ...probe,
      }).expect(200);
      expect(JSON.stringify(r.body)).not.toContain('Zebra');
      expect(JSON.stringify(r.body)).not.toContain(hidden.id);
      expect(r.body.data.hiddenMatches).toBeGreaterThanOrEqual(1);
      const c = r.body.data.candidates[0];
      expect(c).toMatchObject({ id: null, name: null, code: null, score: null, distanceM: null, outOfScope: true });
      expect(c.matchedOn.length).toBeGreaterThan(0);
    }
    // field employee via sync push (customer.field.create only): DUPLICATE_SUSPECTED never names the hidden customer
    const op = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Anything', phone: hidden.phone } });
    const pr = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(field.headers)
      .send({ operations: [op] })
      .expect(200);
    const res = pr.body.data.results[0];
    expect(JSON.stringify(res)).not.toContain('Zebra');
    expect(JSON.stringify(res)).not.toContain(hidden.id);
    expect(res.error.code).toBe('DUPLICATE_SUSPECTED');
    expect(res.error.details.hiddenMatches).toBeGreaterThanOrEqual(1);
  });

  it('H1: the duplicate check is rate-limited per session (probe throttle)', async () => {
    const hh = await createHarness({ PROBE_RATE_LIMIT_MAX: '3' });
    try {
      const s = await webLogin(hh, A.code, A.adminEmail, DEMO_PASSWORD);
      const codes: number[] = [];
      for (let i = 0; i < 5; i++)
        codes.push(
          (
            await hh
              .http()
              .post(`${api}/admin/customers/duplicates/check`)
              .set(s.headers)
              .send({ name: `probe ${i}` })
          ).status,
        );
      expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
      expect(codes.slice(3)).toEqual([429, 429]);
    } finally {
      await hh.close();
    }
  });

  it('M1: import rows / error reports only for the uploader (or org-wide scope); commit by others refused', async () => {
    await grantToRole(h, A.tenantId, 'MANAGER', ['customer.record.import']);
    manager = await webLogin(h, A.code, '9876543211');
    const up = await upload(
      admin,
      'customer',
      `customer_code,name,phone\n${hidden.code},Zebra Renamed,9000011111\nNEWX-1,New One,9123456780\n`,
    );
    expect(up.status).toBe(202);
    await idle();
    const id = up.body.data.id as string;
    await req('get', `/admin/imports/${id}`, manager).expect(404);
    await req('get', `/admin/imports/${id}/rows`, manager).expect(404);
    await req('get', `/admin/imports/${id}/errors.csv`, manager).expect(404);
    await req('post', `/admin/imports/${id}/commit`, manager, {}).expect(404);
    await idle();
    expect((await h.owner.customer.findUniqueOrThrow({ where: { id: hidden.id } })).name).toBe(hidden.name);
    expect(JSON.stringify((await req('get', '/admin/imports', manager).expect(200)).body)).not.toContain(id);
    // the uploader reads the rows; the read is audited
    await req('get', `/admin/imports/${id}/rows`, admin).expect(200);
    expect(
      await h.owner.auditLog.count({ where: { tenantId: A.tenantId, action: 'import.rows_viewed', entityId: id } }),
    ).toBeGreaterThan(0);
  });

  it('secondary leaks: parent name, beat members, locate geofences, customer 360', async () => {
    const hid = (
      await req('post', '/admin/customers', admin, {
        name: 'Hidden Parent Wholesale',
        phone: '9000022222',
        assignedUserId: A.adminId,
        territoryNodeId: null,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const child = (
      await req('post', '/admin/customers', admin, {
        name: 'Visible Child Shop',
        phone: '9000033333',
        assignedUserId: A.userId,
        parentCustomerId: hid.id,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const md = (await req('get', `/admin/customers/${child.id}`, manager).expect(200)).body.data;
    expect(md.parentName).not.toBe('Hidden Parent Wholesale');
    await req('get', `/admin/customers/${hid.id}/360`, manager).expect(404);

    const beat = (
      await req('post', '/admin/beats', admin, {
        name: 'Mixed Beat',
        customerIds: [hid.id, child.id],
        reason: 'x',
      }).expect(200)
    ).body.data;
    await req('post', `/admin/beats/${beat.id}/assignments`, admin, {
      kind: 'USER',
      targetId: A.userId,
      effectiveFrom: A.today,
      version: beat.version,
      reason: 'x',
      confirmImpact: true,
    }).expect(200);
    const mb = await req('get', `/admin/beats/${beat.id}`, manager).expect(200);
    expect(JSON.stringify(mb.body)).not.toContain('Hidden Parent Wholesale');
    expect(mb.body.data.hiddenCustomers).toBe(1);
    expect(mb.body.data.customers).toEqual([
      expect.objectContaining({ customerId: hid.id, outOfScope: true, name: null, lat: null, assignedUserId: null }),
      expect.objectContaining({ customerId: child.id, outOfScope: false, name: 'Visible Child Shop' }),
    ]);

    // a geofence linked to a territory node outside the manager's scope is not reported by locate
    const nodes = await h.owner.hierarchyNode.findMany({
      where: { tenantId: A.tenantId, treeKey: 'TERRITORY', deletedAt: null },
    });
    let outNode: string | null = null;
    for (const n of nodes) {
      const r = await req('get', `/admin/territories/${n.id}/boundary/history`, manager);
      if (r.status === 404) {
        outNode = n.id;
        break;
      }
    }
    if (outNode) {
      await req('post', '/admin/geofences', admin, {
        code: 'SECRETGF',
        name: 'Secret Depot',
        shape: 'CIRCLE',
        centerLat: 10.5,
        centerLng: 76.5,
        radiusM: 200,
        territoryNodeId: outNode,
        reason: 'x',
      }).expect(200);
      const lo = await req('get', '/admin/territories/locate?lat=10.5&lng=76.5', manager).expect(200);
      expect(JSON.stringify(lo.body)).not.toContain('Secret Depot');
      const la = await req('get', '/admin/territories/locate?lat=10.5&lng=76.5', admin).expect(200);
      expect(JSON.stringify(la.body)).toContain('Secret Depot');
    }
  });

  it('M3: transfer cannot hand over customers without customer.record.reassign; preview has no side effects', async () => {
    const pv = await req('post', `/admin/employees/${A.userId}/exit/preview`, admin, { kind: 'EXIT', reason: 'x' });
    expect(pv.status).toBe(200);
    await h.http().get(`${api}/auth/me`).set(field.headers).expect(200);
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: A.userId } })).status).toBe('ACTIVE');

    await grantToRole(h, A.tenantId, 'MANAGER', ['employee.record.transfer', 'employee.record.edit']);
    manager = await webLogin(h, A.code, '9876543211');
    const tr = await req('post', `/admin/employees/${A.userId}/transfer`, manager, {
      reassignments: [{ group: 'customers', mode: 'REASSIGN', toUserId: A.managerId }],
      reason: 'audit',
    });
    expect(tr.status).toBe(403);
    expect(tr.body.error.details).toMatchObject({ permission: 'customer.record.reassign', group: 'customers' });
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, assignedUserId: A.managerId } })).toBe(0);
  });

  it('module off: geofence → customer link refused; suspended tenant stops a queued import', async () => {
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'customers', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const a2 = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await req('get', '/admin/customers', a2).expect(403);
    const r3 = await req('post', '/admin/geofences', a2, {
      code: 'GM',
      name: 'x',
      shape: 'CIRCLE',
      centerLat: 1,
      centerLng: 1,
      radiusM: 100,
      customerId: A.customerIds[0],
      reason: 'x',
    });
    expect(r3.status).toBe(400);
    expect(r3.body.error.details).toEqual([expect.objectContaining({ path: 'customerId', code: 'MODULE_DISABLED' })]);
    await h.owner.tenantEntitlementOverride.deleteMany({ where: { tenantId: A.tenantId, featureKey: 'customers' } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });

    // M2: a job queued before suspension writes nothing after it (queued in the DB, then the runner is kicked)
    await idle();
    const up = await upload(admin, 'customer', 'customer_code,name\nSUSP-1,Suspended Co\n');
    expect(up.status).toBe(202);
    await idle();
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { status: 'SUSPENDED' } });
    await h.owner.importJob.update({
      where: { id: up.body.data.id },
      data: { mode: 'COMMIT', status: 'QUEUED', committedBy: A.adminId, attempt: 0 },
    });
    h.app.get(ImportRunner).kick(A.tenantId, up.body.data.id);
    await idle();
    expect(await h.owner.customer.findFirst({ where: { tenantId: A.tenantId, code: 'SUSP-1' } })).toBeNull();
    const job = await h.owner.importJob.findUniqueOrThrow({ where: { id: up.body.data.id } });
    expect(job.status).toBe('FAILED');
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { status: 'ACTIVE' } });
  });

  it('DoS: malicious XLSX / KML / polygon are refused fast, off the event loop; no raw body off the upload route', async () => {
    const n = 40_000;
    const sheet = '<worksheet><sheetData>' + '<row>'.repeat(n) + '</sheetData></worksheet>';
    const zip = zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheet) }, { level: 9 });
    let t = Date.now();
    const r = await h
      .http()
      .post(`${api}/admin/imports/customer?fileName=x.xlsx`)
      .set(admin.headers)
      .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .send(Buffer.from(zip));
    expect(r.status).toBe(400);
    expect(Date.now() - t).toBeLessThan(3000);
    // octet-stream is not an upload type; a non-import route never buffers a raw body
    // (the server may answer and close before the client finished sending: EPIPE / ECONNRESET count as refused)
    const big = await h
      .http()
      .post(`${api}/auth/otp/request`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(5 * 1024 * 1024, 65))
      .then(
        (r) => r.status,
        (e: NodeJS.ErrnoException) => e.code ?? 'ERR',
      );
    expect([400, 413, 415, 'EPIPE', 'ECONNRESET']).toContain(big);
    // an unauthenticated upload is refused before the body is read
    const anon = await h
      .http()
      .post(`${api}/admin/imports/customer?fileName=a.csv`)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from('customer_code,name\nX,Y\n'));
    expect(anon.status).toBe(401);
    const terr = Object.values(A.nodeIds.TERRITORY ?? {})[0];
    if (terr) {
      t = Date.now();
      const k = await req('put', `/admin/territories/${terr}/boundary`, admin, {
        format: 'KML',
        kml: '<Placemark>'.repeat(60_000),
        reason: 'x',
      });
      expect(k.status).toBe(400);
      expect(Date.now() - t).toBeLessThan(3000);
      const ring: number[][] = [];
      for (let i = 0; i < 30_000; i++) {
        const a = (2 * Math.PI * i) / 30_000;
        ring.push([+(73 + Math.cos(a)).toFixed(4), +(19 + Math.sin(a)).toFixed(4)]);
      }
      t = Date.now();
      const g = await req('put', `/admin/territories/${terr}/boundary`, admin, {
        format: 'GEOJSON',
        geometry: { type: 'Polygon', coordinates: [ring] },
        reason: 'x',
      });
      expect(g.status).toBe(400);
      expect(JSON.stringify(g.body.error.details)).toContain('TOO_MANY_VERTICES');
      expect(Date.now() - t).toBeLessThan(3000);
    }
  });
});
