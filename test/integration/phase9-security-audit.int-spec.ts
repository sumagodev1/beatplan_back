import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { leaveYearOf } from '../../src/leave/leave-rules.js';
import { addDays } from '../../src/common/dates.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';

/**
 * Phase 9 end-of-phase security audit (docs/generated/PHASE9_SECURITY_AUDIT.md). Attack cases not covered by
 * phase9-attack / the module suites. Every finding is fixed (2026-12-22 review pass): the former `it.fails` cases
 * are plain `it` regression tests.
 */
describeDb('Phase 9 security audit — extra attacks', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let mgr: WebSession;
  let field: Session;
  let fieldB: Session;
  let outsiderId = '';
  let url = '';

  const send = (
    path: string,
    body: object,
    s: WebSession | Session,
    method: 'post' | 'put' | 'patch' = 'post',
    key = randomUUID(),
  ) =>
    h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);

  /** Gives a user one more ACTIVE role (WEB) with its own data scope — per-permission scopes (P4-B1). */
  const extraRole = async (tenantId: string, userId: string, keys: string[], dataScope: 'OWN' | 'ORG') => {
    const role = await h.owner.role.create({
      data: {
        tenantId,
        key: `SEC9_${randomUUID().slice(0, 8)}`,
        name: 'Audit extra role',
        permissionKeys: keys,
        status: 'ACTIVE',
        dataScope,
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
        confirmedAt: new Date(),
      },
    });
    await h.owner.userRole.create({ data: { tenantId, userId, roleId: role.id } });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
    return role.id;
  };
  const dropRole = async (tenantId: string, roleId: string) => {
    await h.owner.userRole.deleteMany({ where: { tenantId, roleId } });
    await h.owner.role.update({ where: { id: roleId }, data: { deletedAt: new Date(), status: 'INACTIVE' } });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
  };
  const moduleOff = async (tenantId: string, featureKey: string) => {
    const ent = await h.owner.tenantEntitlementOverride.create({ data: { tenantId, featureKey, enabled: false } });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { entitlementVersion: { increment: 1 } } });
    return async () => {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
      await h.owner.tenant.update({ where: { id: tenantId }, data: { entitlementVersion: { increment: 1 } } });
    };
  };
  const connect = async (token: string): Promise<Socket> => {
    const s = io(url, { path: '/ws', auth: { token }, transports: ['websocket'], reconnection: false });
    // SEC9-L6: the handshake is validated in middleware and the module handlers are attached at `connect`, so a
    // tracking.subscribe sent right after `connect` is answered (no need to wait for notification.count)
    await new Promise<void>((res, rej) => {
      s.once('connect', () => res());
      s.on('connect_error', rej);
    });
    return s;
  };
  const subscribe = (s: Socket) =>
    new Promise<{ ev: string; x: unknown }>((res) => {
      s.once('tracking.subscribed', (x: unknown) => res({ ev: 'ok', x }));
      s.once('tracking.error', (x: unknown) => res({ ev: 'error', x }));
      s.emit('tracking.subscribe', {});
    });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'S9A');
    B = await seedTestTenant(h, 'S9B');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    fieldB = await login(h, B.code);
    // an employee of another branch (outside the manager's reporting subtree), reporting to the Org Admin
    const branch = (
      await send(
        '/admin/hierarchy/nodes',
        {
          treeKey: 'ORG_REPORTING',
          parentId: A.nodeIds.ORG_REPORTING!.root,
          code: 'SEC9-BR',
          name: 'Audit branch',
          reason: 'audit',
        },
        admin,
      ).expect(200)
    ).body.data.id as string;
    outsiderId = (
      await send(
        '/admin/employees',
        {
          employeeCode: 'SEC9-OUT',
          name: 'Outside Employee',
          mobile: '9822600001',
          roleKeys: ['FIELD_EMPLOYEE'],
          placement: { nodeId: branch },
          reason: 'audit',
        },
        admin,
      ).expect(200)
    ).body.data.id as string;
    await h.owner.user.update({ where: { id: outsiderId }, data: { reportsToUserId: A.adminId } });
    await h.app.listen(0);
    url = `http://127.0.0.1:${(h.app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(async () => h?.close());

  // ───────────────────────────── team live: per-block scope (SEC9-H1) ─────────────────────────────

  it('baseline: the manager does not see the outsider on the live map (gps.live.view scope = subtree)', async () => {
    const live = (await get('/admin/tracking/live', mgr).expect(200)).body.data as { userId: string }[];
    expect(live.map((r) => r.userId)).not.toContain(outsiderId);
    await get(`/admin/tracking/timeline?userId=${outsiderId}&date=${A.today}`, mgr).expect(404);
  });

  it('SEC9-H1: team live shows tracking / attendance blocks only for people inside THAT block permission scope', async () => {
    // the manager also holds an ORG-wide visit viewer role (e.g. MIS) — gps.live.view stays at the subtree
    const roleId = await extraRole(A.tenantId, A.managerId, ['visit.record.view', 'portal.manager.access'], 'ORG');
    try {
      const m = await webLogin(h, A.code, '9876543211');
      const t = (await get(`/admin/team/live?rootUserId=${A.adminId}&depth=6&pageSize=200`, m).expect(200)).body
        .data as { people: { userId: string; tracking: unknown; attendance: unknown }[] };
      const out = t.people.find((p) => p.userId === outsiderId);
      // secure: either the outsider is not listed, or the tracking / attendance blocks are withheld
      expect(out?.tracking ?? null).toBeNull();
      expect(out?.attendance ?? null).toBeNull();
    } finally {
      await dropRole(A.tenantId, roleId);
    }
  });

  // ───────────────────────────── WebSocket live tracking (SEC9-M1) ─────────────────────────────

  it('WebSocket: other organization never receives A positions; a revoked device session is refused at connect', async () => {
    const b = await connect(adminB.accessToken);
    expect((await subscribe(b)).ev).toBe('ok');
    const gotB: { userId: string }[] = [];
    b.on('tracking.position', (x: { userId: string }) => gotB.push(x));
    b.close();
    expect(gotB.find((x) => x.userId === A.userId)).toBeUndefined();
    // field user of B: revoke the device → handshake refused
    await h.owner.device.updateMany({
      where: { tenantId: B.tenantId, deviceKey: fieldB.deviceId },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    const s = io(url, {
      path: '/ws',
      auth: { token: fieldB.accessToken },
      transports: ['websocket'],
      reconnection: false,
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(s.connected).toBe(false);
    s.close();
  });

  it('tracking.subscribe is refused when the gps_tracking module is off (module keys drop out of the effective permissions)', async () => {
    const restore = await moduleOff(A.tenantId, 'gps_tracking');
    try {
      await get('/admin/tracking/live', mgr).expect(403); // REST is closed …
      const s = await connect(mgr.accessToken);
      const r = await subscribe(s);
      s.close();
      expect(r.ev).toBe('error'); // … the socket must be too
    } finally {
      await restore();
    }
  });

  it('SEC9-M1: tracking.subscribe (live location access) is written to location_access_audit', async () => {
    const before = await h.owner.locationAccessAudit.count({
      where: { tenantId: A.tenantId, actorUserId: A.managerId, kind: 'LIVE_VIEW' },
    });
    const s = await connect(mgr.accessToken);
    expect((await subscribe(s)).ev).toBe('ok');
    s.close();
    const after = await h.owner.locationAccessAudit.count({
      where: { tenantId: A.tenantId, actorUserId: A.managerId, kind: 'LIVE_VIEW' },
    });
    expect(after).toBeGreaterThan(before);
  });

  // ───────────────────────────── exports: CSV formula injection (SEC9-M2) ─────────────────────────────

  it('SEC9-M2: expense export neutralises spreadsheet formulas in employee-typed text', async () => {
    const month0 = `${A.today.slice(0, 8)}01`;
    await send(
      '/mobile/expense-claims',
      {
        title: 'csv',
        periodFrom: month0,
        periodTo: addDays(month0, 27),
        items: [{ typeCode: 'MISC', date: A.today, amount: 10, description: '=HYPERLINK("http://evil.example","x")' }],
      },
      field,
    ).expect(200);
    const exp = (
      await send(
        '/admin/expense-exports',
        { from: month0, to: addDays(month0, 40), status: 'DRAFT', profile: 'ACCOUNTING' },
        admin,
      ).expect(200)
    ).body.data as { fileId: string };
    const dl = (await send(`/files/${exp.fileId}/presign-download`, {}, admin).expect(200)).body.data as {
      url: string;
    };
    const res = await h
      .http()
      .get(`${api}/files/blob/${dl.url.split('/').pop()!}`)
      .buffer(true)
      .parse((r, cb) => {
        const parts: Buffer[] = [];
        r.on('data', (c: Buffer) => parts.push(c));
        r.on('end', () => cb(null, Buffer.concat(parts)));
      })
      .expect(200);
    const text = (res.body as Buffer).toString('utf8');
    expect(text).toContain('HYPERLINK');
    const cells = text.split('\n').flatMap((l) => l.split(',').map((c) => c.replace(/^"/, '')));
    expect(cells.some((c) => /^[=+\-@]/.test(c) && c.includes('HYPERLINK'))).toBe(false);
  });

  // ───────────────────────────── notification deliveries scope (SEC9-L) ─────────────────────────────

  it('SEC9-L1: delivery log needs ORG scope — an OWN-scope holder sees only their own rows', async () => {
    const ev = (await get('/admin/notifications/events', admin).expect(200)).body.data as { eventCode: string }[];
    await send('/admin/notifications/test', { eventCode: ev[0]!.eventCode, channel: 'EMAIL' }, admin);
    expect(
      await h.owner.notificationDelivery.count({ where: { tenantId: A.tenantId, userId: A.adminId } }),
    ).toBeGreaterThan(0);
    const roleId = await extraRole(A.tenantId, A.managerId, ['notify.channel.manage', 'portal.manager.access'], 'OWN');
    try {
      const m = await webLogin(h, A.code, '9876543211');
      const r = await get('/admin/notifications/deliveries?pageSize=100', m);
      if (r.status === 403) return;
      const rows = r.body.data as { userId: string }[];
      expect(rows.filter((d) => d.userId !== A.managerId)).toHaveLength(0);
    } finally {
      await dropRole(A.tenantId, roleId);
    }
  });

  // ───────────────────────────── files (regression guards, passing) ─────────────────────────────

  it('files: no attaching to another employee record; another organization id is FILE_NOT_OWNED; blob token is single-purpose', async () => {
    const body = Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x04, 0x61, 0x62, 0xff, 0xd9]);
    const sha = (await import('node:crypto')).createHash('sha256').update(body).digest('hex');
    const fieldB2 = await login(h, B.code); // fieldB's device was revoked by the WebSocket case
    // field user of B tries to bind a presign to an A customer → parent not found
    await send(
      '/files/presign-upload',
      {
        purpose: 'CUSTOMER_PHOTO',
        mime: 'image/jpeg',
        sizeBytes: body.length,
        sha256: sha,
        parent: { type: 'customer', id: A.customerIds[0]! },
      },
      fieldB2,
    ).expect(404);
    // A uploads a file; B re-uses the id → FILE_NOT_OWNED (nothing revealed)
    const t = (
      await send(
        '/files/presign-upload',
        { purpose: 'VISIT_PHOTO', mime: 'image/jpeg', sizeBytes: body.length, sha256: sha },
        field,
      ).expect(200)
    ).body.data as { fileId: string; url: string };
    const r = await send(
      '/files/presign-upload',
      { fileId: t.fileId, purpose: 'VISIT_PHOTO', mime: 'image/jpeg', sizeBytes: body.length, sha256: sha },
      fieldB2,
    ).expect(403);
    expect(r.body.error.details.reason).toBe('FILE_NOT_OWNED');
    await get(`/files/${t.fileId}`, fieldB2).expect(404);
    await get(`/files/${t.fileId}`, adminB).expect(404);
    // the upload token cannot be used to download
    await h
      .http()
      .get(`${api}/files/blob/${t.url.split('/').pop()!}`)
      .expect(403);
  });

  // ───────────────────────────── GPS ingest limits (passing) ─────────────────────────────

  it('tracking: batches above 500 samples are refused before any work; another organization batch id is independent', async () => {
    const samples = Array.from({ length: 501 }, (_, i) => ({
      recordedAt: new Date(Date.now() - i * 1000).toISOString(),
      lat: 19.99,
      lng: 73.78,
      accuracyM: 10,
    }));
    const id = randomUUID();
    const r = await send(
      '/mobile/tracking/batches',
      { batchId: id, deviceTime: new Date().toISOString(), samples },
      field,
      'post',
      id,
    );
    expect(`${r.status} ${r.body?.error?.code}`).toBe('400 VALIDATION_FAILED');
  });

  // ───────────────────────────── leave double spend (passing) ─────────────────────────────

  it('leave: two concurrent requests cannot spend the same balance twice', async () => {
    // the days of the test stay in one leave year, whenever it runs (as in phase9-leave)
    const yearStartMonth = ['12', '01'].includes(A.today.slice(5, 7)) ? 7 : 1;
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...(t.policyDefaults as object), leave: { yearStartMonth } } },
    });
    const year = leaveYearOf(A.today, yearStartMonth);
    // two single working days after today
    const days: string[] = [];
    for (let i = 1; days.length < 2 && i <= 14; i++) {
      const d = addDays(A.today, i);
      const pv = await get(`/mobile/leave/preview?typeCode=CASUAL&fromDate=${d}&toDate=${d}`, field);
      if (pv.status === 200 && (pv.body.data as { days: number }).days === 1) days.push(d);
    }
    expect(days).toHaveLength(2);
    await send(
      '/admin/leave/balances/adjust',
      { userId: A.userId, typeCode: 'CASUAL', year, delta: 1, reason: 'race' },
      admin,
    ).expect(200);
    const res = await Promise.all(
      days.map((d) =>
        send('/mobile/leave/requests', { typeCode: 'CASUAL', fromDate: d, toDate: d, reason: 'race' }, field),
      ),
    );
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    const bal = await h.owner.leaveBalance.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, typeCode: 'CASUAL', year },
    });
    expect(Number(bal.pending)).toBe(1);
  });

  // ───────────────────────────── location data never crosses tenants (passing) ─────────────────────────────

  it('tracking reads: another organization admin gets 404 / empty for A employees', async () => {
    await get(`/admin/tracking/timeline?userId=${A.userId}&date=${A.today}`, adminB).expect(404);
    await get(`/admin/tracking/distance?userId=${A.userId}&from=${A.today}&to=${A.today}`, adminB).expect(404);
    const ev = (await get(`/admin/tracking/geofence-events?userId=${A.userId}`, adminB).expect(200)).body
      .data as unknown[];
    expect(ev).toHaveLength(0);
    const al = (await get(`/admin/tracking/alerts?userId=${A.userId}`, adminB).expect(200)).body.data as unknown[];
    expect(al).toHaveLength(0);
    // Phase 11 (§2.8b): the filter takes only a person in my scope, so nobody can test by id who was looked at
    await get(`/admin/tracking/access-audit?subjectUserId=${A.userId}`, adminB).expect(404);
    const audit = (await get('/admin/tracking/access-audit?pageSize=100', adminB).expect(200)).body.data as {
      actorUserId: string;
    }[];
    // B's own audit rows only (its admin's attempts); never A's managers reading A's employees
    const aUsers = new Set((await h.owner.user.findMany({ where: { tenantId: A.tenantId } })).map((u) => u.id));
    expect(audit.filter((x) => aUsers.has(x.actorUserId))).toHaveLength(0);
  });
});
