import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AppConfig } from '../../src/config/config.schema.js';
import { ExpoPushAdapter } from '../../src/notifications/push/push-adapters.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { plainJpeg, sha256 } from '../support/files.js';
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

/**
 * Phase 10 end-of-phase security audit (docs/generated/PHASE10_SECURITY_AUDIT.md): attack cases not covered by
 * phase10-attack / the module suites. `it.fails` = an open finding (turn into a plain `it` with the fix).
 */
const api = '/api/v1';
const L = (en: string) => ({ en, hi: en, mr: en });
type S = { headers: Record<string, string> };
type Res = {
  status: string;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; details?: Record<string, unknown> };
};
type Change = { id: string; deleted: boolean };
type Rec = { id: string; version: number };

describeDb('Phase 10 security audit — extra attacks', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;
  let other: Session;
  let otherId = '';
  let mgrPhone: Session;
  let mgrB: Session;

  const req = (method: 'get' | 'post' | 'patch', path: string, s: S, body?: object) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body ? r.send(body) : r;
  };
  const push = async (s: S, ops: object[]) =>
    (await req('post', '/mobile/sync/push', s, { operations: ops }).expect(200)).body.data.results as Res[];
  const pullAll = async (s: S, cursor = '') => {
    const changes: Change[] = [];
    let c = cursor;
    for (let i = 0; i < 20; i++) {
      const q = c ? `&cursor=${encodeURIComponent(c)}` : '';
      const d = (await req('get', `/mobile/sync/pull?dataset=entity_records${q}`, s).expect(200)).body.data as {
        changes: Change[];
        nextCursor: string;
        hasMore: boolean;
      };
      changes.push(...d.changes);
      c = d.nextCursor;
      if (!d.hasMore) break;
    }
    return { changes, cursor: c };
  };
  const presign = (s: S, body: Buffer, over: object = {}) =>
    req('post', '/files/presign-upload', s, {
      purpose: 'FORM_FILE',
      mime: 'image/jpeg',
      sizeBytes: body.length,
      sha256: sha256(body),
      ...over,
    });
  const upload = async (s: S, purpose = 'FORM_FILE') => {
    const body = plainJpeg(randomUUID());
    const t = (await presign(s, body, { purpose }).expect(200)).body.data as { fileId: string; url: string };
    const u = new URL(t.url);
    await h
      .http()
      .put(u.pathname + u.search)
      .set('Content-Type', 'image/jpeg')
      .send(body)
      .expect(200);
    await req('post', `/files/${t.fileId}/complete`, s, { sha256: sha256(body) }).expect(200);
    return t.fileId;
  };
  const kitOp = (over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) =>
    syncOp({
      entity: 'entity_record',
      op: 'CREATE',
      payload: { entityKey: 'kit', data: { tag: `K-${randomUUID().slice(0, 6)}`, ...data } },
      ...over,
    });
  const createKit = async (s: S, photos: string[] = []) =>
    (
      await req('post', '/entities/kit/records', s, {
        data: { tag: `K-${randomUUID().slice(0, 6)}`, photos },
      }).expect(201)
    ).body.data as Rec;
  /** Role permission keys changed as the owner; every request reads them from the database (authz_version). */
  const setKeys = async (key: string, fn: (k: string[]) => string[]) => {
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key, deletedAt: null } });
    await h.owner.role.update({ where: { id: role.id }, data: { permissionKeys: fn(role.permissionKeys) } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    return role.permissionKeys;
  };
  const moduleOff = async (featureKey: string, fn: () => Promise<void>) => {
    const bump = () =>
      h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const o = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey, enabled: false },
    });
    await bump();
    try {
      await fn();
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: o.id } });
      await bump();
    }
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10X');
    B = await seedTestTenant(h, 'P10Y');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await req('post', '/admin/studio/workflows', admin, {
      key: 'kit_flow',
      labels: L('Kit flow'),
      definition: {
        states: [
          { code: 'OPEN', category: 'OPEN', labels: L('Open'), initial: true, color: '#64748B' },
          { code: 'CHECKED', category: 'IN_PROGRESS', labels: L('Checked'), color: '#2563EB' },
          { code: 'CLOSED', category: 'DONE', labels: L('Closed'), terminal: true, color: '#16A34A' },
        ],
        transitions: [
          { from: 'OPEN', to: 'CHECKED', action: 'check', labels: L('Check'), evidence: { photo: true } },
          { from: 'CHECKED', to: 'CLOSED', action: 'close', labels: L('Close') },
        ],
      },
      reason: 'kits',
    }).expect(201);
    await req('post', '/admin/studio/workflows/kit_flow/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req('post', '/admin/studio/entities', admin, {
      key: 'kit',
      labels: L('Kit'),
      pluralLabels: L('Kits'),
      definition: {
        schema: {
          schemaVersion: 1,
          fields: [
            { key: 'tag', type: 'text', labels: L('Tag'), required: true },
            { key: 'photos', type: 'photo', labels: L('Photos'), maxFiles: 3 },
          ],
        },
        titleTemplate: '{tag}',
        searchFields: ['tag'],
        workflowKey: 'kit_flow',
        ownerMode: 'ASSIGNED',
        mobileOffline: true,
      },
      reason: 'r',
    }).expect(201);
    await req('post', '/admin/studio/entities/kit/publish', admin, { version: 1, reason: 'go' }).expect(201);
    const add = (keys: string[]) => (k: string[]) => [...new Set([...k, ...keys])];
    const kit = ['entity.kit.view', 'entity.kit.create', 'entity.kit.update'];
    await setKeys('FIELD_EMPLOYEE', add([...kit, 'form.submission.create']));
    await setKeys('MANAGER', add(kit));
    await setKeys('ORG_ADMIN', add(kit));
    const fieldRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        employeeCode: `OUT-${randomUUID().slice(0, 6)}`,
        name: 'Outsider',
        mobile: '9876500078',
        status: 'ACTIVE',
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    otherId = u.id;
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId: fieldRole.id } });
    field = await login(h, A.code);
    other = await login(h, A.code, '9876500078');
    mgrPhone = await login(h, A.code, '9876543211');
    mgrB = await login(h, B.code, '9876543211');
  });
  afterAll(async () => h?.close());

  // ───────────── findings ─────────────

  describe('SEC10-M1: replaying an old operationId', () => {
    let last: Res;
    let title = '';
    it('setup: manager edits a record from the phone, loses every record permission, then replays', async () => {
      const rec = await createKit(field);
      const op = syncOp({
        entity: 'entity_record',
        op: 'UPDATE',
        entityId: rec.id,
        baseVersion: rec.version,
        payload: { data: { tag: 'by manager' } },
      });
      expect((await push(mgrPhone, [op]))[0]!.status).toBe('ACCEPTED');
      const before = await setKeys('MANAGER', (k) => k.filter((x) => !x.startsWith('entity.kit.')));
      try {
        await req('get', `/entities/kit/records/${rec.id}`, mgrPhone).expect(403);
        title = `later-${randomUUID().slice(0, 6)}`;
        await req('patch', `/entities/kit/records/${rec.id}`, field, {
          data: { tag: title },
          version: rec.version + 1,
        }).expect(200);
        last = (await push(mgrPhone, [op]))[0]!;
      } finally {
        await setKeys('MANAGER', () => before);
      }
      expect(last.status).toBe('DUPLICATE_ALREADY_PROCESSED');
    });
    it('must not return the current record without view permission', () => {
      expect(title).not.toBe('');
      expect(JSON.stringify(last)).not.toContain(title);
    });
  });

  describe('SEC10-M2: a record reassigned away from the phone user', () => {
    let gone: Change | undefined;
    let recId = '';
    it('setup: admin creates for the field user, phone pulls, admin reassigns, phone pulls again', async () => {
      recId = (
        (
          await req('post', '/entities/kit/records', admin, {
            data: { tag: 'assigned' },
            ownerUserId: A.userId,
          }).expect(201)
        ).body.data as Rec
      ).id;
      const first = await pullAll(field);
      expect(first.changes.find((c) => c.id === recId)).toMatchObject({ deleted: false });
      await req('patch', `/entities/kit/records/${recId}`, admin, { ownerUserId: otherId, version: 1 }).expect(200);
      await req('get', `/entities/kit/records/${recId}`, field).expect(404);
      expect((await pullAll(other)).changes.find((c) => c.id === recId)).toMatchObject({ deleted: false });
      gone = (await pullAll(field, first.cursor)).changes.find((c) => c.id === recId);
    });
    it('the previous owner must get a tombstone', () => {
      expect(recId).not.toBe('');
      expect(gone).toMatchObject({ deleted: true });
    });
    it('an edit the previous owner still had queued comes back as a visible refusal (contract §7.3, L3)', async () => {
      const [r] = await push(field, [
        syncOp({
          entity: 'entity_record',
          op: 'UPDATE',
          entityId: recId,
          baseVersion: 2,
          payload: { data: { tag: 'x' } },
        }),
      ]);
      expect(r).toMatchObject({ status: 'REJECTED', error: { code: 'NOT_FOUND' } });
      expect(JSON.stringify(r)).not.toContain('assigned');
    });
  });

  describe('SEC10-M3: transition evidence named in the record values, then removed', () => {
    let after: { parentType: string | null; parentId: string | null };
    let recId = '';
    it('setup: evidence photo on a transition, then two ordinary edits', async () => {
      const rec = await createKit(field);
      recId = rec.id;
      const ev = await upload(field, 'ENTITY_ATTACHMENT');
      const [t] = await push(field, [
        syncOp({
          entity: 'entity_record',
          op: 'ACTION',
          action: 'transition',
          entityId: rec.id,
          baseVersion: rec.version,
          payload: { transitionKey: 'check', evidence: { photos: [ev] } },
        }),
      ]);
      expect(t, JSON.stringify(t)).toMatchObject({ status: 'ACCEPTED' });
      const parent = () =>
        h.owner.fileMetadata.findUniqueOrThrow({
          where: { id: ev },
          select: { parentType: true, parentId: true },
        });
      expect(await parent()).toEqual({ parentType: 'entity_record', parentId: rec.id });
      const v = Number(t!.serverRecord!.version);
      const edit = (photos: string[], version: number) =>
        req('patch', `/entities/kit/records/${rec.id}`, field, { data: { photos }, version });
      // fixed: the evidence id is refused as a field value (it would let a later edit detach it)
      const refused = await edit([ev], v).expect(400);
      expect(refused.body.error.details).toEqual([
        expect.objectContaining({ code: 'NOT_ALLOWED', params: expect.objectContaining({ reason: 'EVIDENCE' }) }),
      ]);
      await edit([], v).expect(200);
      after = await parent();
    });
    it('the evidence must stay on the record', () => {
      expect(recId).not.toBe('');
      expect(after).toEqual({ parentType: 'entity_record', parentId: recId });
    });
  });

  describe('SEC10-L1: files of records while the module is off', () => {
    let byManager = 0;
    let byOwner = 0;
    it('setup: record photos are read with dynamic_entities switched off', async () => {
      const mine = await upload(field);
      await createKit(field, [mine]);
      const f = await upload(admin);
      await req('post', '/entities/kit/records', admin, {
        data: { tag: 'with photo', photos: [f] },
        ownerUserId: A.userId,
      }).expect(201);
      await req('get', `/files/${mine}`, mgrPhone).expect(200);
      await req('get', `/files/${f}`, field).expect(200);
      await moduleOff('dynamic_entities', async () => {
        await req('get', '/entities/kit/records', field).expect(403);
        byManager = (await req('post', `/files/${mine}/presign-download`, mgrPhone)).status;
        byOwner = (await req('post', `/files/${f}/presign-download`, field)).status;
      });
    });
    it('a manager (reads through the view permission) is refused', () => {
      expect(byManager).toBe(404);
    });
    it('the record owner who did not upload the file must be refused too', () => {
      // fixed: refused like the manager. 404, not 403: with the module off the entity permissions are not held, so the
      // record is not visible and the file answers as unknown (no existence signal) — same code as the manager case
      expect(byOwner).toBe(404);
    });
  });

  describe('SEC10-L2: Expo ticket errors', () => {
    let error = '';
    const token = 'ExponentPushToken[secret-device-token]';
    it('setup: Expo answers DeviceNotRegistered with its usual message', async () => {
      const srv: Server = createServer((_q, r) => {
        r.setHeader('content-type', 'application/json');
        r.end(
          JSON.stringify({
            data: [
              {
                status: 'error',
                message: `"${token}" is not a registered push notification recipient`,
                details: { error: 'DeviceNotRegistered' },
              },
            ],
          }),
        );
      });
      await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
      try {
        const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
        const r = await new ExpoPushAdapter({ EXPO_PUSH_URL: url } as AppConfig).send({
          tenantId: A.tenantId,
          deliveryId: randomUUID(),
          userId: A.userId,
          channel: 'PUSH',
          to: token,
          title: 't',
          body: 'b',
          link: null,
          urgent: false,
          templateKey: 'x',
        });
        expect(r.ok).toBe(false);
        if (!r.ok) error = r.error;
      } finally {
        await new Promise((ok) => srv.close(ok));
      }
      expect(error).toContain('DeviceNotRegistered');
    });
    it.fails('the stored delivery error must not contain the device token', () => {
      expect(error).not.toBe('');
      expect(error).not.toContain(token);
    });
  });

  // ───────────── guards that hold ─────────────

  it('a pending offline file id cannot be claimed, read or re-used by anyone else', async () => {
    const id = randomUUID();
    const [r] = await push(field, [kitOp({}, { photos: [id] })]);
    expect(r!.status).toBe('ACCEPTED');
    const body = plainJpeg('squat');
    await presign(other, body, { fileId: id }).expect(403);
    await presign(mgrB, body, { fileId: id }).expect(403);
    await req('get', `/files/${id}`, other).expect(404);
    await req('get', `/files/${id}`, mgrB).expect(404);
    await req('post', `/files/${id}/complete`, other, { sha256: sha256(body) }).expect(404);
    for (const s of [other, mgrPhone]) {
      const [x] = await push(s, [kitOp({}, { photos: [id] })]);
      expect(x).toMatchObject({ status: 'REJECTED', error: { code: 'FORBIDDEN' } });
    }
    expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id } })).toMatchObject({
      tenantId: A.tenantId,
      ownerUserId: A.userId,
      status: 'PENDING_UPLOAD',
    });
    await presign(field, body, { fileId: id }).expect(200);
  });

  it('nobody attaches a file to a record outside their scope or organization', async () => {
    const rec = await createKit(field);
    const parent = { type: 'entity_record', id: rec.id };
    for (const s of [other, mgrB]) await presign(s, plainJpeg('x'), { parent }).expect(404);
  });

  it('sync: another person’s record cannot be read or changed; forged owner and taken ids are refused', async () => {
    const rec = await createKit(field);
    const upd = { entity: 'entity_record', op: 'UPDATE', entityId: rec.id, payload: { data: { tag: 'x' } } };
    // both a wrong and the right baseVersion: no copy of the record comes back
    for (const baseVersion of [rec.version, 99]) {
      const [r] = await push(other, [syncOp({ ...upd, baseVersion })]);
      expect(r).toMatchObject({ status: 'REJECTED', error: { code: 'NOT_FOUND' } });
      expect(r!.serverRecord).toBeUndefined();
    }
    const [move] = await push(other, [
      syncOp({
        entity: 'entity_record',
        op: 'ACTION',
        action: 'transition',
        entityId: rec.id,
        baseVersion: rec.version,
        payload: { transitionKey: 'check' },
      }),
    ]);
    expect(move!.status).toBe('REJECTED');
    expect(move!.serverRecord).toBeUndefined();
    const [taken, forged, foreignOwner] = await push(other, [
      kitOp({ entityId: rec.id }),
      kitOp({ payload: { entityKey: 'kit', data: { tag: 'f' }, ownerUserId: A.userId } }),
      kitOp({ payload: { entityKey: 'kit', data: { tag: 'f' }, ownerUserId: B.userId } }),
    ]);
    expect(taken).toMatchObject({ status: 'REJECTED', error: { code: 'DUPLICATE' } });
    for (const x of [forged, foreignOwner])
      expect(x).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    expect((await h.owner.entityRecord.findUniqueOrThrow({ where: { id: rec.id } })).version).toBe(rec.version);
  });

  it('an operationId of another person answers without their record', async () => {
    const op = kitOp({}, { tag: 'private-tag' });
    expect((await push(field, [op]))[0]!.status).toBe('ACCEPTED');
    const [r] = await push(other, [op]);
    expect(r!.status).not.toBe('ACCEPTED');
    expect(r!.serverRecord).toBeUndefined();
  });

  it('tracking_batches: FORCE RLS, no UPDATE for the API role, other organization sees nothing', async () => {
    await h.owner.$executeRaw`INSERT INTO tracking_batches (tenant_id, user_id, batch_id, received, stored)
      VALUES (${A.tenantId}::uuid, ${A.userId}::uuid, ${randomUUID()}::uuid, 1, 1)`;
    const [t] = await h.owner.$queryRaw<{ rls: boolean; force: boolean }[]>`
      SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class WHERE relname = 'tracking_batches'`;
    expect(t).toEqual({ rls: true, force: true });
    const db = h.app.get(PrismaService);
    const count = (tenant: string) =>
      db.withTenant(tenant, (tx) => tx.trackingBatchReceipt.count({ where: { tenantId: A.tenantId } }));
    expect(await count(A.tenantId)).toBeGreaterThan(0);
    expect(await count(B.tenantId)).toBe(0);
    expect(await db.client.trackingBatchReceipt.count()).toBe(0);
    await expect(
      db.withTenant(A.tenantId, (tx) => tx.$executeRaw`UPDATE tracking_batches SET stored = 0`),
    ).rejects.toThrow(/permission denied/);
    await expect(
      db.withTenant(
        B.tenantId,
        (tx) => tx.$executeRaw`INSERT INTO tracking_batches (tenant_id, user_id, batch_id, received, stored)
          VALUES (${A.tenantId}::uuid, ${A.userId}::uuid, ${randomUUID()}::uuid, 1, 1)`,
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('suspended organization and revoked device: the new phone routes are closed', async () => {
    const paths = [
      '/mobile/tracking/live',
      `/mobile/tracking/timeline?userId=${B.userId}&date=${B.today}`,
      '/mobile/replanning-events',
      '/mobile/tasks',
      `/mobile/customers/${B.customerIds[0]!}/timeline`,
      `/mobile/team/members/${B.userId}/day`,
    ];
    for (const p of paths) expect((await req('get', p, mgrB)).status, p).toBe(200);
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { status: 'SUSPENDED' } });
    for (const p of [...paths, '/mobile/sync/pull?dataset=entity_records'])
      expect([401, 403], `${p} (suspended)`).toContain((await req('get', p, mgrB)).status);
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { status: 'ACTIVE' } });
    const ab = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    const devs = (await req('get', '/admin/devices?status=ACTIVE&pageSize=10', ab).expect(200)).body.data as {
      id: string;
    }[];
    for (const d of devs)
      await req('post', `/admin/devices/${d.id}/revoke`, ab, { reason: 'lost', wipe: false }).expect(200);
    for (const p of [...paths, '/mobile/sync/pull?dataset=entity_records'])
      expect([401, 403], `${p} (revoked)`).toContain((await req('get', p, mgrB)).status);
  });
});
