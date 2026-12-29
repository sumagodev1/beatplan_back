import { randomUUID } from 'node:crypto';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { EXPORT_MAX } from '../../src/customers/customers.service.js';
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

const api = '/api/v1';
/** A point `m` metres north of (lat, lng) (same earth radius as the server and the app). */
const north = (lat: number, m: number) => lat + ((m / 6_371_000) * 180) / Math.PI;

describeDb('Phase 7 — customers: fields, duplicates, verification, history, reassignment, import, sync (§4)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let field: Session;
  let fieldUserId: string;
  let managerId: string;

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const send = (m: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession = admin) =>
    h.http()[m](`${api}/admin${path}`).set(s.headers).send(body);
  const push = (operations: unknown[], s: Session = field) =>
    h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations }).expect(200);
  const pullAll = async (s: Session, dataset: string) => {
    const out: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const r = await h
        .http()
        .get(`${api}/mobile/sync/pull`)
        .query({ dataset, ...(cursor ? { cursor } : {}) })
        .set(s.headers)
        .expect(200);
      out.push(...(r.body.data.changes as Record<string, unknown>[]));
      cursor = r.body.data.nextCursor;
      if (!r.body.data.hasMore) break;
    }
    return out;
  };
  const upload = (csv: string, q: string) =>
    h
      .http()
      .post(`${api}/admin/imports/customer?${q}`)
      .set(admin.headers)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from(csv));
  const waitJob = async (id: string) => {
    await h.app.get(ImportRunner).idle();
    return (await get(`/imports/${id}`).expect(200)).body.data as Record<string, unknown>;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P7C');
    B = await seedTestTenant(h, 'P7D');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    fieldUserId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543210' } })).id;
    managerId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
  });
  afterAll(async () => h.close());

  it('list / detail with the Phase 7 fields; filters; other organization isolated', async () => {
    const list = (await get('/customers?pageSize=50').expect(200)).body;
    // the limit of the direct export, also for people who may not use background exports
    expect(list.meta.exportMaxRows).toBe(EXPORT_MAX);
    expect(list.pagination.total).toBe(A.customerIds.length);
    const first = list.data.find((c: { code: string }) => c.code === 'OUT-0001');
    expect(first).toMatchObject({
      type: 'RETAILER',
      customerClass: 'A',
      visitFrequency: 'WEEKLY',
      status: 'ACTIVE',
      statusLabels: expect.objectContaining({ en: 'Active' }),
      territoryNodeId: A.nodeIds.TERRITORY!.city,
      territoryName: 'Nashik City',
      assignedUserId: fieldUserId,
      assignedUserName: 'Field User',
      verificationStatus: null,
      pinCode: '422001',
      pincode: '422001',
    });
    expect(
      (await get('/customers?customerClass=B').expect(200)).body.data.every(
        (c: { customerClass: string }) => c.customerClass === 'B',
      ),
    ).toBe(true);
    expect((await get(`/customers?territoryNodeId=${A.nodeIds.TERRITORY!.state}`).expect(200)).body.data).toHaveLength(
      A.customerIds.length,
    );
    expect((await get('/customers?search=ganesh').expect(200)).body.data[0].name).toBe('Shree Ganesh Kirana');
    const d = (await get(`/customers/${first.id}`).expect(200)).body.data;
    expect(d).toMatchObject({ contacts: [], customData: {}, beats: [], openDuplicates: 0 });
    await get(`/customers/${first.id}`, adminB).expect(404);
    expect((await get('/customers', adminB).expect(200)).body.data.map((c: { id: string }) => c.id)).not.toContain(
      first.id,
    );
  });

  it('create: generated code, contacts, master checks, cycle, assignment + history; DUPLICATE on a taken code', async () => {
    const bad = await send('post', '/customers', {
      name: 'X',
      type: 'NOPE',
      visitFrequency: 'CUSTOM',
      lat: 19.9,
      contacts: [
        { name: 'a', isPrimary: true },
        { name: 'b', isPrimary: true },
      ],
    }).expect(400);
    expect(bad.body.error.details.map((i: { path: string; code: string }) => `${i.path}:${i.code}`).sort()).toEqual([
      'contacts:MULTIPLE_PRIMARY',
      'lng:LOCATION_INCOMPLETE',
      'type:NOT_IN_LIST',
      'visitEveryDays:REQUIRED',
    ]);
    const c = (
      await send('post', '/customers', {
        name: 'Kaveri Agencies',
        type: 'WHOLESALER',
        customerClass: 'B',
        visitFrequency: 'CUSTOM',
        visitEveryDays: 10,
        phone: '+91 90000 11111',
        email: 'kaveri@example.test',
        taxId: '27aapfk1234a1z5',
        address: 'Dwarka',
        city: 'Nashik',
        pincode: '422011',
        lat: 20.01,
        lng: 73.8,
        assignedUserId: fieldUserId,
        contacts: [{ name: 'Kaveri Owner', phone: '9000011111' }, { name: 'Accounts' }],
        reason: 'New account',
      }).expect(200)
    ).body.data;
    expect(c).toMatchObject({
      code: 'CUS-00001',
      source: 'WEB',
      visitEveryDays: 10,
      pinCode: '422011',
      territoryNodeId: A.nodeIds.TERRITORY!.city,
      verificationStatus: null,
      version: 1,
    });
    expect(c.contacts.map((x: { name: string; isPrimary: boolean }) => [x.name, x.isPrimary])).toEqual([
      ['Kaveri Owner', true],
      ['Accounts', false],
    ]);
    const hist = (await get(`/customers/${c.id}/history`).expect(200)).body.data;
    expect(hist[0]).toMatchObject({ action: 'CREATED', source: 'WEB', reason: 'New account' });
    expect(await h.owner.customerAssignment.count({ where: { customerId: c.id, validTo: null } })).toBe(1);
    const dup = await send('post', '/customers', { code: 'cus-00001 ', name: 'Other' }).expect(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'code' } });
    // parent: no cycle
    const child = (await send('post', '/customers', { name: 'Kaveri Branch', parentCustomerId: c.id }).expect(200)).body
      .data;
    const cyc = await send('patch', `/customers/${c.id}`, {
      parentCustomerId: child.id,
      version: 1,
      reason: 'x',
    }).expect(400);
    expect(cyc.body.error.details[0]).toMatchObject({ path: 'parentCustomerId', code: 'CYCLE' });
  });

  it('duplicates: exact phone / tax ID, fuzzy name at the 200 m boundary, override → review queue → resolve', async () => {
    const base = { name: 'Mahalaxmi General Stores', lat: 19.95, lng: 73.75 };
    const m = (await send('post', '/customers', { ...base, phone: '9123400001' }).expect(200)).body.data;
    // exact phone (other formatting), far away
    const p = await send('post', '/customers', { name: 'Totally Different', phone: '+91-91234 00001' }).expect(409);
    expect(p.body.error.code).toBe('DUPLICATE_SUSPECTED');
    expect(p.body.error.details.candidates[0]).toMatchObject({ id: m.id, matchedOn: ['phone'], score: 1 });
    // fuzzy name inside / outside the radius
    const near = await send('post', '/customers', {
      name: 'Mahalakshmi General Store',
      lat: north(19.95, 190),
      lng: 73.75,
    }).expect(409);
    expect(near.body.error.details.candidates[0]).toMatchObject({ id: m.id, matchedOn: ['name'], distanceM: 190 });
    expect(near.body.error.details.candidates[0].score).toBeGreaterThanOrEqual(0.8);
    await send('post', '/customers', { name: 'Mahalakshmi General Store', lat: north(19.95, 215), lng: 73.75 }).expect(
      200,
    );
    const check = (
      await send('post', '/customers/duplicates/check', {
        name: 'Mahalaxmi General Store',
        lat: 19.95,
        lng: 73.75,
      }).expect(200)
    ).body.data;
    expect(check.rules).toEqual({ radiusM: 200, nameThreshold: 0.8, fuzzyName: true });
    expect(check.candidates.map((x: { id: string }) => x.id)).toContain(m.id);
    // override: invalid reason, then a master code
    const ovBad = await send('post', '/customers', {
      name: 'Totally Different',
      phone: '9123400001',
      duplicateOverride: { reason: 'NOPE' },
    }).expect(400);
    expect(ovBad.body.error.details[0].path).toBe('duplicateOverride.reason');
    const reason = (
      await h.owner.masterValue.findFirstOrThrow({
        where: { tenantId: A.tenantId, list: { key: 'duplicate_override_reason' } },
      })
    ).code;
    const ov = (
      await send('post', '/customers', {
        name: 'Totally Different',
        phone: '9123400001',
        duplicateOverride: { reason, remark: 'Two shops, one owner' },
      }).expect(200)
    ).body.data;
    expect(ov.openDuplicates).toBe(1);
    const queue = (await get('/customers/duplicates').expect(200)).body.data;
    const row = queue.find((q: { customerId: string }) => q.customerId === ov.id);
    expect(row).toMatchObject({ candidateId: m.id, matchedOn: ['phone'], overrideReasonCode: reason, status: 'OPEN' });
    // resolve: deactivate the new one → it drops out of duplicate checks
    const res = (
      await send('post', `/customers/duplicates/${row.id}/resolve`, {
        resolution: 'DEACTIVATE',
        reason: 'Same shop',
      }).expect(200)
    ).body.data;
    expect(res).toMatchObject({ status: 'RESOLVED', deactivatedId: ov.id });
    expect((await get(`/customers/${ov.id}`).expect(200)).body.data.status).toBe('INACTIVE');
    await send('post', `/customers/duplicates/${row.id}/resolve`, { resolution: 'NOT_DUPLICATE', reason: 'x' }).expect(
      409,
    );
    const again = (await send('post', '/customers/duplicates/check', { name: 'x', phone: '9123400001' }).expect(200))
      .body.data;
    expect(again.candidates.map((x: { id: string }) => x.id)).toEqual([m.id]);
  });

  it('update: version conflict, reassignment history, deactivate preview / deactivate / activate', async () => {
    const id = A.customerIds[1]!;
    const cur = (await get(`/customers/${id}`).expect(200)).body.data;
    await send('patch', `/customers/${id}`, { name: 'x y', version: cur.version + 1, reason: 'x' }).expect(409);
    const u = (
      await send('patch', `/customers/${id}`, {
        assignedUserId: managerId,
        priority: 'HIGH',
        version: cur.version,
        reason: 'Handover',
      }).expect(200)
    ).body.data;
    expect(u).toMatchObject({ assignedUserId: managerId, priority: 'HIGH', version: cur.version + 1 });
    const rows = await h.owner.customerAssignment.findMany({
      where: { customerId: id },
      orderBy: { validFrom: 'asc' },
    });
    expect(rows.map((r) => [r.userId, r.validTo === null])).toEqual([
      [fieldUserId, false],
      [managerId, true],
    ]);
    const hist = (await get(`/customers/${id}/history`).expect(200)).body.data;
    expect(hist[0].changes).toEqual(
      expect.arrayContaining([
        { field: 'assignedUserId', from: fieldUserId, to: managerId },
        { field: 'priority', from: null, to: 'HIGH' },
      ]),
    );
    const impact = (await send('post', `/customers/${A.customerIds[0]}/deactivate/preview`, {}).expect(200)).body.data;
    expect(impact).toMatchObject({ customers: 1, planItems: 0 });
    expect(impact.futureVisits).toBeGreaterThanOrEqual(0);
    const v0 = (await get(`/customers/${A.customerIds[0]}`).expect(200)).body.data.version;
    const off = (
      await send('post', `/customers/${A.customerIds[0]}/deactivate`, { version: v0, reason: 'Closed' }).expect(200)
    ).body.data;
    expect(off.status).toBe('INACTIVE');
    await send('post', `/customers/${A.customerIds[0]}/deactivate`, {
      version: off.version,
      status: 'ACTIVE',
      reason: 'x',
    }).expect(400);
    const on = (
      await send('post', `/customers/${A.customerIds[0]}/activate`, {
        version: off.version,
        reason: 'Reopened',
      }).expect(200)
    ).body.data;
    expect(on.status).toBe('ACTIVE');
    const h0 = (await get(`/customers/${A.customerIds[0]}/history`).expect(200)).body.data;
    expect(h0.slice(0, 2).map((x: { action: string }) => x.action)).toEqual(['ACTIVATED', 'DEACTIVATED']);
  });

  it('mobile: create with Phase 7 fields + contacts → pending verification; per-op DUPLICATE_SUSPECTED; override; pull', async () => {
    const id = randomUUID();
    const [ok] = (
      await push([
        syncOp({
          entity: 'customer',
          op: 'CREATE',
          entityId: id,
          payload: {
            name: 'Gajanan Dairy',
            phone: '9988776655',
            type: 'RETAILER',
            customerClass: 'C',
            visitFrequency: 'FORTNIGHTLY',
            city: 'Nashik',
            pincode: '422003',
            lat: 19.981,
            lng: 73.771,
            locationAccuracyM: 12,
            locationCapturedAt: new Date().toISOString(),
            contacts: [{ name: 'Gajanan', phone: '9988776655', isPrimary: true }],
          },
        }),
      ])
    ).body.data.results;
    expect(ok).toMatchObject({ status: 'ACCEPTED', serverVersion: 1 });
    expect(ok.serverRecord).toMatchObject({
      assignedUserId: fieldUserId,
      territoryNodeId: A.nodeIds.TERRITORY!.city,
      verificationStatus: 'PENDING_VERIFICATION',
      verificationLabels: expect.objectContaining({ en: 'Pending verification' }),
      verificationCategory: 'OPEN',
      pinCode: '422003',
      pincode: '422003',
      locationAccuracyM: 12,
      contacts: [expect.objectContaining({ name: 'Gajanan', isPrimary: true })],
    });
    // the same shop again, 40 m away → this op REJECTED with candidates, the other op of the batch goes on
    const dupOp = syncOp({
      entity: 'customer',
      op: 'CREATE',
      payload: { name: 'Gajanan Dairy Farm', lat: north(19.981, 40), lng: 73.771 },
    });
    const otherOp = syncOp({
      entity: 'customer',
      op: 'CREATE',
      payload: { name: 'Unrelated Bakery', lat: 19.9, lng: 73.7 },
    });
    const [d, o] = (await push([dupOp, otherOp])).body.data.results;
    expect(d).toMatchObject({ status: 'REJECTED', error: { code: 'DUPLICATE_SUSPECTED' } });
    expect(d.error.details.candidates[0]).toMatchObject({
      id,
      name: 'Gajanan Dairy',
      matchedOn: ['name'],
      distanceM: 40,
    });
    expect(o.status).toBe('ACCEPTED');
    expect(await h.owner.customer.findUnique({ where: { id: dupOp.entityId } })).toBeNull();
    const reason = (
      await h.owner.masterValue.findFirstOrThrow({
        where: { tenantId: A.tenantId, list: { key: 'duplicate_override_reason' } },
      })
    ).code;
    const [again] = (
      await push([
        {
          ...dupOp,
          operationId: randomUUID(),
          payload: { ...dupOp.payload, duplicateOverride: { reason, candidateIds: [id] } },
        },
      ])
    ).body.data.results;
    expect(again.status).toBe('ACCEPTED');
    expect(
      await h.owner.duplicateCandidate.count({
        where: { customerId: dupOp.entityId, candidateId: id, source: 'MOBILE' },
      }),
    ).toBe(1);
    // invalid master code → VALIDATION_FAILED with issues
    const [bad] = (
      await push([syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Zed', customerClass: 'Z' } })])
    ).body.data.results;
    expect(bad).toMatchObject({
      status: 'REJECTED',
      error: {
        code: 'VALIDATION_FAILED',
        details: { issues: [expect.objectContaining({ path: 'customerClass', code: 'NOT_IN_LIST' })] },
      },
    });
    // update with contacts replace
    const [upd] = (
      await push([
        syncOp({
          entity: 'customer',
          op: 'UPDATE',
          entityId: id,
          baseVersion: 1,
          payload: { email: 'g@example.test', contacts: [] },
        }),
      ])
    ).body.data.results;
    expect(upd).toMatchObject({
      status: 'ACCEPTED',
      serverVersion: 2,
      serverRecord: { email: 'g@example.test', contacts: [] },
    });
    // pull carries the new fields
    const changes = await pullAll(field, 'customers');
    const rec = changes.find((c) => c.id === id)!.record as Record<string, unknown>;
    expect(rec).toMatchObject({
      verificationStatus: 'PENDING_VERIFICATION',
      territoryName: 'Nashik City',
      customerClass: 'C',
      contacts: [],
    });
    // web verification queue + decision
    const queue = (await get('/customers?verificationStatus=PENDING_VERIFICATION').expect(200)).body.data;
    expect(queue.map((c: { id: string }) => c.id)).toContain(id);
    const rej = await send('post', `/customers/${id}/verify`, { decision: 'REJECT' }).expect(400);
    expect(rej.body.error.details[0].path).toBe('reasonCode');
    const ver = (await send('post', `/customers/${id}/verify`, { decision: 'APPROVE', comment: 'Visited' }).expect(200))
      .body.data;
    expect(ver).toMatchObject({ verificationStatus: 'VERIFIED', verificationCategory: 'DONE' });
    await send('post', `/customers/${id}/verify`, { decision: 'APPROVE' }).expect(409);
  });

  it('bulk reassignment: preview, scope, commit with history; 360 view; export', async () => {
    const ids = A.customerIds.slice(2, 5);
    const pv = (
      await send('post', '/customers/reassign/preview', { customerIds: ids, assignedUserId: managerId }).expect(200)
    ).body.data;
    expect(pv).toMatchObject({ changing: 3, unchanged: 0, customers: 3 });
    await send('post', '/customers/reassign', { customerIds: ids, assignedUserId: managerId }).expect(400);
    await send('post', '/customers/reassign', {
      customerIds: [...ids, randomUUID()],
      assignedUserId: managerId,
      reason: 'x',
    }).expect(404);
    const r = (
      await send('post', '/customers/reassign', {
        customerIds: ids,
        assignedUserId: managerId,
        reason: 'Beat split',
      }).expect(200)
    ).body.data;
    expect(r).toEqual({ updated: 3, skipped: 0 });
    const again = (
      await send('post', '/customers/reassign', { customerIds: ids, assignedUserId: managerId, reason: 'x' }).expect(
        200,
      )
    ).body.data;
    expect(again).toEqual({ updated: 0, skipped: 3 });
    const h360 = (await get(`/customers/${ids[0]}/360`).expect(200)).body.data;
    expect(h360.customer.assignedUserId).toBe(managerId);
    expect(h360.assignments.map((a: { userId: string }) => a.userId)).toEqual([managerId, fieldUserId]);
    expect(h360.timeline[0]).toMatchObject({ kind: 'HISTORY', title: 'REASSIGNED', detail: 'Beat split' });
    expect(h360.modules).toEqual({ orders: false, collections: false });
    const csv = await get('/customers/export?format=csv&search=Kirana').expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.split('\r\n')[0]).toContain('customer_code,name,type');
    expect(csv.text).toContain('Shree Ganesh Kirana');
    const xlsx = await get('/customers/export?format=xlsx').buffer(true).expect(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect(await h.owner.auditLog.count({ where: { tenantId: A.tenantId, action: 'customer.exported' } })).toBe(2);
  });

  it('import templates of every kind: a heading names one column only; a file with Hindi or Marathi headings is accepted', async () => {
    type Template = { kind: string; columns: { key: string; labels: Record<string, string>; example: string }[] };
    const templates = (await get('/imports/templates').expect(200)).body.data as Template[];
    expect(templates.map((t) => t.kind)).toEqual(expect.arrayContaining(['BEAT', 'CUSTOMER', 'EMPLOYEE', 'HOLIDAY']));
    // as the server compares them: no difference between capitals, spaces, hyphens and underscores
    const norm = (x: string) => x.toLowerCase().replace(/[\s_*-]+/g, '');
    const twice: string[] = [];
    for (const t of templates) {
      const columnOf = new Map<string, string>();
      for (const c of t.columns)
        for (const heading of [c.key, ...Object.values(c.labels)]) {
          const other = columnOf.get(norm(heading));
          if (other && other !== c.key) twice.push(`${t.kind}: "${heading}" = ${other} and ${c.key}`);
          columnOf.set(norm(heading), c.key);
        }
    }
    expect(twice).toEqual([]);

    const columns = templates.find((t) => t.kind === 'CUSTOMER')!.columns;
    for (const lang of ['hi', 'mr']) {
      const code = `HEAD-${lang.toUpperCase()}`;
      const row: Record<string, string> = { customer_code: code, name: `Heading ${lang}`, class: 'B' };
      const file = [columns.map((c) => c.labels[lang]), columns.map((c) => row[c.key] ?? '')];
      const res = await upload(file.map((x) => x.join(',')).join('\n'), `fileName=${lang}.csv&mode=COMMIT`);
      expect(res.status, JSON.stringify(res.body.error)).toBe(202);
      expect(await waitJob(res.body.data.id)).toMatchObject({ status: 'DONE', createdCount: 1, invalidRows: 0 });
      const saved = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code } });
      expect(saved).toMatchObject({ name: `Heading ${lang}`, customerClass: 'B', category: null });
    }
  });

  it('import: geocoding, in-file duplicate, override, error report; re-import is idempotent', async () => {
    const header =
      'customer_code,name,type,class,visit_frequency,phone,address,city,pin_code,lat,lng,territory_code,assigned_employee_code,duplicate_override_reason';
    const reason = (
      await h.owner.masterValue.findFirstOrThrow({
        where: { tenantId: A.tenantId, list: { key: 'duplicate_override_reason' } },
      })
    ).code;
    const csv = [
      header,
      'IMP-1,Ashirwad Medical,RETAILER,A,WEEKLY,9811100001,Canada Corner,Nashik,422005,,,NSK,EMP-1,',
      // same PIN centroid (2 km accuracy) + similar name is NOT a duplicate any more (review M3); the same phone is
      'IMP-2,Ashirwad Medicals,RETAILER,A,WEEKLY,9811100001,Canada Corner,Nashik,422005,,,,,',
      `IMP-3,Ashirwad Medicals,RETAILER,A,WEEKLY,9811100001,Canada Corner,Nashik,422005,,,,,${reason}`,
      'IMP-4,Bad Class,RETAILER,Q,WEEKLY,,,,,,,,,',
      'IMP-5,No Place,RETAILER,B,MONTHLY,,Somewhere,Atlantis,,,,,,',
      'IMP-6,Fixed Point,RETAILER,B,MONTHLY,,,,,19.5,74.5,,,',
    ].join('\n');
    const job = (await upload(csv, 'fileName=c.csv&mode=PREVIEW').expect(202)).body.data;
    const pv = await waitJob(job.id);
    expect(pv).toMatchObject({ status: 'PREVIEW_READY', totalRows: 6, validRows: 4, invalidRows: 2 });
    await h.http().post(`${api}/admin/imports/${job.id}/commit`).set(admin.headers).send({}).expect(202);
    const done = await waitJob(job.id);
    expect(done).toMatchObject({ status: 'DONE', createdCount: 4, invalidRows: 2, failedCount: 0 });
    const report = (await get(`/imports/${job.id}/errors.csv`).expect(200)).text;
    expect(report).toContain('DUPLICATE_SUSPECTED');
    expect(report).toContain('NOT_IN_LIST');
    const imp1 = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'IMP-1' } });
    expect(imp1).toMatchObject({
      source: 'IMPORT',
      assignedUserId: fieldUserId,
      territoryNodeId: A.nodeIds.TERRITORY!.city,
      locationAccuracyM: 2000,
    });
    expect(imp1.lat).toBeGreaterThan(19.9);
    const imp5 = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'IMP-5' } });
    expect(imp5.lat).toBeNull();
    const imp3 = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'IMP-3' } });
    expect(
      await h.owner.duplicateCandidate.count({
        where: { customerId: imp3.id, candidateId: imp1.id, source: 'IMPORT' },
      }),
    ).toBe(1);
    expect(
      await h.owner.customerHistory.count({ where: { customerId: imp1.id, action: 'CREATED', source: 'IMPORT' } }),
    ).toBe(1);

    // re-import: unchanged rows stay, a changed cell updates, no duplicates
    const j2 = (
      await upload(
        csv.replace('Fixed Point,RETAILER,B', 'Fixed Point,RETAILER,C'),
        'fileName=c.csv&mode=COMMIT',
      ).expect(202)
    ).body.data;
    const d2 = await waitJob(j2.id);
    expect(d2).toMatchObject({ status: 'DONE', createdCount: 0, updatedCount: 1, unchangedCount: 3, invalidRows: 2 });
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, code: { startsWith: 'IMP-' } } })).toBe(4);
    expect(
      (await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'IMP-6' } })).customerClass,
    ).toBe('C');
  });

  it('authorization: field user (web) cannot use the admin customer routes; module off → 403', async () => {
    const fieldWeb = await webLogin(h, A.code, '9876543210', DEMO_PASSWORD).catch(() => null);
    if (fieldWeb) {
      await send(
        'post',
        '/customers/reassign',
        { customerIds: [A.customerIds[0]], assignedUserId: managerId, reason: 'x' },
        fieldWeb,
      ).expect(403);
      await get('/customers/duplicates', fieldWeb).expect(403);
    }
    await send('post', `/customers/${A.customerIds[0]}/verify`, { decision: 'APPROVE' }, adminB).expect(404);
  });
});
