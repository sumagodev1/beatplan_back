import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FilesService } from '../../src/files/files.service.js';
import { withTenantTx } from '../../src/prisma/prisma.service.js';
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
 * Phase 10 review (PHASE10_CONTRACT §11.7): files named in custom entity record values (photo / file / signature) are
 * linked to the record on create, update and offline sync; reading them follows the record's own view permission +
 * data scope. Foreign, unfinished (online) or wrong-purpose files are refused; offline replay links nothing twice.
 */
const api = '/api/v1';
const L = (en: string) => ({ en, hi: en, mr: en });
type S = { headers: Record<string, string> };
type Ticket = { fileId: string; url: string; headers: Record<string, string> };
type Res = { status: string; error?: { code: string; details?: Record<string, unknown> } };

describeDb('Phase 10 — record file values follow the record', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;
  let other: Session;
  let mgr: WebSession;
  let fieldB: Session;

  const req = (method: 'get' | 'post' | 'patch', path: string, s: S, body?: object) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body ? r.send(body) : r;
  };
  const presign = async (s: S, body: Buffer, purpose = 'FORM_FILE') =>
    (
      await req('post', '/files/presign-upload', s, {
        purpose,
        mime: 'image/jpeg',
        sizeBytes: body.length,
        sha256: sha256(body),
      }).expect(200)
    ).body.data as Ticket;
  /** presign + PUT + complete → READY file id */
  const upload = async (s: S, purpose = 'FORM_FILE') => {
    const body = plainJpeg(randomUUID());
    const t = await presign(s, body, purpose);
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
  const push = async (s: S, ops: object[]) =>
    (await req('post', '/mobile/sync/push', s, { operations: ops }).expect(200)).body.data.results as Res[];
  const parentOf = async (id: string) =>
    h.owner.fileMetadata.findUniqueOrThrow({ where: { id }, select: { parentType: true, parentId: true } });
  let seq = 0;
  const kit = (photos: string[]) => ({ tag: `K-${++seq}-${randomUUID().slice(0, 4)}`, photos });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10F');
    B = await seedTestTenant(h, 'P10G');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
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
        ownerMode: 'CREATOR',
        mobileOffline: true,
      },
      reason: 'r',
    }).expect(201);
    await req('post', '/admin/studio/entities/kit/publish', admin, { version: 1, reason: 'go' }).expect(201);
    const roles = (await req('get', '/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    for (const key of ['FIELD_EMPLOYEE', 'MANAGER']) {
      const id = roles.find((r) => r.key === key)!.id;
      const role = (await req('get', `/admin/roles/${id}`, admin).expect(200)).body.data;
      await req('patch', `/admin/roles/${id}`, admin, {
        permissionKeys: [
          ...role.permissionKeys,
          'entity.kit.view',
          'entity.kit.create',
          'entity.kit.update',
          ...(key === 'MANAGER' ? ['entity.kit.delete'] : []),
        ],
        reason: 'kits',
        version: role.version,
      }).expect(200);
    }
    // a second field employee, not under the manager and with OWN scope: out of scope for the field user's records
    const fieldRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        employeeCode: `OUT-${randomUUID().slice(0, 6)}`,
        name: 'Outsider',
        mobile: '9876500077',
        status: 'ACTIVE',
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId: fieldRole.id } });
    field = await login(h, A.code);
    other = await login(h, A.code, '9876500077');
    mgr = await webLogin(h, A.code, '9876543211');
    fieldB = await login(h, B.code);
  });
  afterAll(async () => h?.close());

  it('online create links READY own files; manager in scope reads, outsider / other tenant cannot', async () => {
    const f1 = await upload(field);
    const rec = (await req('post', '/entities/kit/records', field, { data: kit([f1]) }).expect(201)).body.data as {
      id: string;
    };
    expect(await parentOf(f1)).toEqual({ parentType: 'entity_record', parentId: rec.id });
    await req('get', `/files/${f1}`, mgr).expect(200);
    await req('post', `/files/${f1}/presign-download`, mgr).expect(200);
    await req('get', `/files/${f1}`, other).expect(404);
    await req('post', `/files/${f1}/presign-download`, other).expect(404);
    await req('get', `/files/${f1}`, fieldB).expect(404);
  });

  it('refused: another person’s file, an unfinished upload (online), a purpose that cannot belong to a record', async () => {
    const foreign = await upload(other);
    const a = await req('post', '/entities/kit/records', field, { data: kit([foreign]) }).expect(403);
    expect(a.body.error.details).toMatchObject({ reason: 'FILE_NOT_OWNED', fileId: foreign });
    expect(await parentOf(foreign)).toEqual({ parentType: null, parentId: null });
    const pending = (await presign(field, plainJpeg('never-sent'))).fileId;
    const b = await req('post', '/entities/kit/records', field, { data: kit([pending]) }).expect(409);
    expect(b.body.error.details).toMatchObject({ reason: 'FILE_NOT_USABLE', status: 'PENDING_UPLOAD' });
    const unknown = randomUUID();
    const c = await req('post', '/entities/kit/records', field, { data: kit([unknown]) }).expect(403);
    expect(c.body.error.details).toMatchObject({ reason: 'FILE_NOT_OWNED' });
    const visit = await upload(field, 'VISIT_PHOTO');
    const d = await req('post', '/entities/kit/records', field, { data: kit([visit]) }).expect(400);
    expect(d.body.error.code).toBe('VALIDATION_FAILED');
    // another organization's file id: invisible, refused the same way, nothing changes there
    const bFile = await upload(fieldB);
    await req('post', '/entities/kit/records', field, { data: kit([bFile]) }).expect(403);
    expect(await parentOf(bFile)).toEqual({ parentType: null, parentId: null });
  });

  it('update: new files linked, removed ones detached; the manager editing keeps someone else’s photo', async () => {
    const f1 = await upload(field);
    const f2 = await upload(field);
    const rec = (await req('post', '/entities/kit/records', field, { data: kit([f1]) }).expect(201)).body.data as {
      id: string;
      version: number;
    };
    const up = (
      await req('patch', `/entities/kit/records/${rec.id}`, field, {
        data: { photos: [f2] },
        version: rec.version,
      }).expect(200)
    ).body.data as { version: number };
    expect(await parentOf(f2)).toEqual({ parentType: 'entity_record', parentId: rec.id });
    expect(await parentOf(f1)).toEqual({ parentType: null, parentId: null });
    // the manager changes another value: the field user's photo stays on the record
    await req('patch', `/entities/kit/records/${rec.id}`, mgr, { data: { tag: 'K-mgr' }, version: up.version }).expect(
      200,
    );
    expect(await parentOf(f2)).toEqual({ parentType: 'entity_record', parentId: rec.id });
  });

  it('offline sync: an id not uploaded yet becomes a pending reference on the record; replay links nothing twice', async () => {
    const later = randomUUID();
    const done = await upload(field);
    const op = syncOp({
      entity: 'entity_record',
      op: 'CREATE',
      payload: { entityKey: 'kit', data: kit([done, later]) },
    });
    const [r1] = await push(field, [op]);
    expect(r1!.status).toBe('ACCEPTED');
    expect(await parentOf(done)).toEqual({ parentType: 'entity_record', parentId: op.entityId });
    const ref = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: later } });
    expect(ref).toMatchObject({
      status: 'PENDING_UPLOAD',
      ownerUserId: A.userId,
      parentType: 'entity_record',
      parentId: op.entityId,
    });
    const [r2] = await push(field, [op]);
    expect(r2!.status).toBe('DUPLICATE_ALREADY_PROCESSED');
    expect(await h.owner.entityRecord.count({ where: { id: op.entityId } })).toBe(1);
    expect(await h.owner.fileMetadata.count({ where: { id: { in: [done, later] } } })).toBe(2);
    expect(await h.owner.fileMetadata.count({ where: { parentType: 'entity_record', parentId: op.entityId } })).toBe(2);
    // offline, someone else's file is still refused
    const foreign = await upload(other);
    const [r3] = await push(field, [
      syncOp({ entity: 'entity_record', op: 'CREATE', payload: { entityKey: 'kit', data: kit([foreign]) } }),
    ]);
    expect(r3!.status).not.toBe('ACCEPTED');
    expect(await parentOf(foreign)).toEqual({ parentType: null, parentId: null });
  });

  it('migration back-fill: records written before link their unambiguous, own, record-purpose files only', async () => {
    const mk = async (photos: string[]) =>
      (await req('post', '/entities/kit/records', field, { data: kit(photos) }).expect(201)).body.data as {
        id: string;
      };
    const own = await upload(field);
    const twice = await upload(field);
    const visit = await upload(field, 'VISIT_PHOTO');
    const foreign = await upload(other);
    const r1 = await mk([own]);
    const r2 = await mk([]);
    const r3 = await mk([]);
    // the state before this change: values hold file ids, nothing linked
    const legacy = async (id: string, photos: string[]) => {
      const r = await h.owner.entityRecord.findUniqueOrThrow({ where: { id } });
      await h.owner.entityRecord.update({
        where: { id },
        data: { data: { ...(r.data as Record<string, unknown>), photos } },
      });
    };
    await legacy(r1.id, [own, foreign, visit]);
    await legacy(r2.id, [twice]);
    await legacy(r3.id, [twice]);
    // security audit L9: the last writer typed the file id of the record's OWNER (another person) → not linked
    const ownersFile = await upload(other);
    const r4 = await mk([]);
    await legacy(r4.id, [ownersFile]);
    const otherId = (await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: ownersFile } })).ownerUserId;
    await h.owner.entityRecord.update({ where: { id: r4.id }, data: { ownerUserId: otherId } });
    await h.owner.fileMetadata.updateMany({
      where: { id: { in: [own, twice, visit, foreign, ownersFile] } },
      data: { parentType: null, parentId: null },
    });
    // the back-fill is one DO block (organization by organization under the tenant policy, no table lock)
    const sql = [readFileSync('prisma/migrations/20270204100000_phase10_record_files/migration.sql', 'utf8')];
    for (const run of [1, 2]) {
      for (const st of sql) await h.owner.$executeRawUnsafe(st);
      expect(await parentOf(own), `run ${run}`).toEqual({ parentType: 'entity_record', parentId: r1.id });
      for (const id of [twice, visit, foreign, ownersFile])
        expect(await parentOf(id)).toEqual({ parentType: null, parentId: null });
    }
    await req('get', `/files/${own}`, mgr).expect(200);
  });

  it('orphan clean-up (review M5 / L7): never a file a live record names; age from the detach; deleted record frees its files', async () => {
    const svc = h.app.get(FilesService);
    const orphans = (at: Date) => withTenantTx(h.owner, A.tenantId, (tx) => svc.removeOrphans(tx, 7, at));
    const old = new Date(Date.now() - 30 * 86_400_000);
    const status = async (id: string) =>
      (await h.owner.fileMetadata.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
    // a file named by two records (left unattached by the back-fill), uploaded a month ago: kept
    const shared = await upload(field);
    const r1 = (await req('post', '/entities/kit/records', field, { data: kit([]) }).expect(201)).body.data as {
      id: string;
    };
    const r2 = (await req('post', '/entities/kit/records', field, { data: kit([]) }).expect(201)).body.data as {
      id: string;
    };
    await h.owner.entityRecordFile.createMany({
      data: [r1.id, r2.id].map((recordId) => ({ tenantId: A.tenantId, recordId, fileId: shared })),
    });
    await h.owner.fileMetadata.update({ where: { id: shared }, data: { createdAt: old } });
    await orphans(new Date());
    expect(await status(shared)).toBe('READY');
    // a photo removed from a month-old record today: kept until files.orphanDays after the removal
    const f = await upload(field);
    const rec = (await req('post', '/entities/kit/records', field, { data: kit([f]) }).expect(201)).body.data as {
      id: string;
      version: number;
    };
    await h.owner.fileMetadata.update({ where: { id: f }, data: { createdAt: old } });
    const up = (
      await req('patch', `/entities/kit/records/${rec.id}`, field, {
        data: { photos: [] },
        version: rec.version,
      }).expect(200)
    ).body.data as { version: number };
    expect((await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: f } })).detachedAt).not.toBeNull();
    await orphans(new Date());
    expect(await status(f)).toBe('READY');
    await orphans(new Date(Date.now() + 8 * 86_400_000));
    expect(await status(f)).toBe('DELETED');
    // L7: deleting a record detaches its files (then they age out like any orphan)
    const g = await upload(field);
    const del = (await req('post', '/entities/kit/records', field, { data: kit([g]) }).expect(201)).body.data as {
      id: string;
      version: number;
    };
    await h
      .http()
      .delete(`${api}/entities/kit/records/${del.id}`)
      .set({ ...mgr.headers, 'Idempotency-Key': randomUUID() })
      .send({ version: del.version })
      .expect(200);
    expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: g } })).toMatchObject({
      parentType: null,
      parentId: null,
      detachedAt: expect.any(Date) as Date,
    });
    expect(await h.owner.entityRecordFile.count({ where: { recordId: del.id } })).toBe(0);
    void up;
  });
});
