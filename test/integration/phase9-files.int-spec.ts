import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { FieldMaintenanceJob, FilesMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { storedBytes } from '../../src/saas/usage.js';
import { withTenantTx } from '../../src/prisma/prisma.service.js';
import { jpegWithExif, plainJpeg, sha256 } from '../support/files.js';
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
type Ticket = { fileId: string; url: string; headers: Record<string, string>; status: string; maxBytes: number };

describeDb('Phase 9 module 1 — files service (§1 / §11.1)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let fieldB: Session;

  const presign = (s: Session | WebSession, body: Record<string, unknown>, key = randomUUID()) =>
    h
      .http()
      .post(`${api}/files/presign-upload`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send(body);
  /** Links are absolute (simulator H2): the test server answers on the path. */
  const local = (url: string) => {
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/files\/blob\//);
    const u = new URL(url);
    return u.pathname + u.search;
  };
  const put = (t: Ticket, body: Buffer) =>
    h
      .http()
      .put(local(t.url))
      .set('Content-Type', t.headers['Content-Type'] ?? 'application/octet-stream')
      .send(body);
  const complete = (s: Session | WebSession, id: string, sha: string) =>
    h.http().post(`${api}/files/${id}/complete`).set(s.headers).send({ sha256: sha });
  /** presign + PUT + complete; returns the meta */
  async function upload(s: Session | WebSession, body: Buffer, extra: Record<string, unknown> = {}) {
    const t = (
      await presign(s, {
        purpose: 'VISIT_PHOTO',
        mime: 'image/jpeg',
        sizeBytes: body.length,
        sha256: sha256(body),
        ...extra,
      }).expect(200)
    ).body.data as Ticket;
    await put(t, body).expect(200);
    return (await complete(s, t.fileId, sha256(body)).expect(200)).body.data as {
      id: string;
      status: string;
      flags: string[];
      exif: { takenAt: string; lat: number; lng: number } | null;
      ownerUserId: string;
    };
  }

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9F');
    B = await seedTestTenant(h, 'P9G');
    field = await login(h, A.code);
    fieldB = await login(h, B.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h?.close());

  it('presign → PUT → complete → READY; download link returns the same bytes; purposes listed', async () => {
    const purposes = await h.http().get(`${api}/files/purposes`).set(field.headers).expect(200);
    expect((purposes.body.data as { key: string }[]).map((p) => p.key)).toEqual(
      expect.arrayContaining(['ATTENDANCE_SELFIE', 'VISIT_PHOTO', 'EXPENSE_RECEIPT', 'EXPORT']),
    );
    const body = plainJpeg('first upload');
    const meta = await upload(field, body);
    expect(meta).toMatchObject({ status: 'READY', ownerUserId: A.userId, flags: [] });
    const got = await h.http().get(`${api}/files/${meta.id}`).set(field.headers).expect(200);
    expect(got.body.data).toMatchObject({
      id: meta.id,
      purpose: 'VISIT_PHOTO',
      mime: 'image/jpeg',
      sizeBytes: body.length,
    });
    const dl = await h.http().post(`${api}/files/${meta.id}/presign-download`).set(field.headers).expect(200);
    expect(Date.parse(dl.body.data.expiresAt) - Date.now()).toBeLessThanOrEqual(5 * 60_000 + 1000);
    const bytes = await h
      .http()
      .get(local(dl.body.data.url as string))
      .buffer(true)
      .parse((res, cb) => {
        const c: Buffer[] = [];
        res.on('data', (d: Buffer) => c.push(d));
        res.on('end', () => cb(null, Buffer.concat(c)));
      });
    expect(bytes.status).toBe(200);
    // Phase 10: the signed link is read cross-origin by <img> on the admin web (access = the signed token)
    expect(bytes.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(bytes.headers['x-content-type-options']).toBe('nosniff');
    // every other route keeps helmet's same-origin
    const plain = await h.http().get(`${api}/files/${meta.id}`).set(field.headers).expect(200);
    expect(plain.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(Buffer.compare(bytes.body as Buffer, body)).toBe(0);
    // complete again (same hash) is idempotent
    await complete(field, meta.id, sha256(body)).expect(200);
    // re-presign of a READY file with the same hash → READY ticket; with another hash → FILE_EXISTS
    const again = await presign(field, {
      fileId: meta.id,
      purpose: 'VISIT_PHOTO',
      mime: 'image/jpeg',
      sizeBytes: body.length,
      sha256: sha256(body),
    }).expect(200);
    expect(again.body.data.status).toBe('READY');
    const clash = await presign(field, {
      fileId: meta.id,
      purpose: 'VISIT_PHOTO',
      mime: 'image/jpeg',
      sizeBytes: 10,
      sha256: sha256(Buffer.from('x')),
    }).expect(409);
    expect(clash.body.error.details.reason).toBe('FILE_EXISTS');
  });

  it('validation: purpose, MIME, size, system-only purpose', async () => {
    const base = { purpose: 'VISIT_PHOTO', mime: 'image/jpeg', sizeBytes: 10, sha256: sha256(Buffer.from('a')) };
    const mime = await presign(field, { ...base, mime: 'application/zip' }).expect(400);
    expect(mime.body.error.details[0]).toMatchObject({ path: 'mime', code: 'NOT_ALLOWED' });
    const big = await presign(field, { ...base, sizeBytes: 50 * 1024 * 1024 }).expect(400);
    expect(big.body.error.details[0]).toMatchObject({
      path: 'sizeBytes',
      code: 'TOO_LARGE',
      params: { max: 10485760 },
    });
    await presign(field, { ...base, purpose: 'NOPE' }).expect(400);
    const sys = await presign(field, { ...base, purpose: 'EXPORT', mime: 'text/csv' }).expect(400);
    expect(sys.body.error.details[0]).toMatchObject({ path: 'purpose', code: 'NOT_ALLOWED' });
    await presign(field, { ...base, sha256: 'xyz' }).expect(400);
    await presign(field, { ...base, parent: { type: 'customer', id: randomUUID() } }).expect(400); // VISIT_PHOTO → visit only
  });

  it('idempotent presign (same key → same ticket); pending file gets a fresh ticket (resume)', async () => {
    const body = plainJpeg('resume');
    const req = { purpose: 'VISIT_PHOTO', mime: 'image/jpeg', sizeBytes: body.length, sha256: sha256(body) };
    const key = randomUUID();
    const a = (await presign(field, req, key).expect(200)).body.data as Ticket;
    const b = (await presign(field, req, key).expect(200)).body.data as Ticket;
    expect(b).toEqual(a);
    const c = (await presign(field, { ...req, fileId: a.fileId }).expect(200)).body.data as Ticket;
    expect(c.fileId).toBe(a.fileId);
    expect(c.status).toBe('PENDING_UPLOAD');
    // nothing uploaded yet → complete says so
    const early = await complete(field, a.fileId, sha256(body)).expect(409);
    expect(early.body.error.details.reason).toBe('NOT_UPLOADED');
    await put(c, body).expect(200);
    expect((await complete(field, a.fileId, sha256(body)).expect(200)).body.data.status).toBe('READY');
    // a second PUT on a READY file is refused
    await put(c, body).expect(409);
  });

  it('hash mismatch, content-type mismatch (REJECTED) and malware (QUARANTINED)', async () => {
    const body = plainJpeg('announced');
    const t = (
      await presign(field, {
        purpose: 'VISIT_PHOTO',
        mime: 'image/jpeg',
        sizeBytes: body.length,
        sha256: sha256(body),
      }).expect(200)
    ).body.data as Ticket;
    const other = plainJpeg('different');
    await put(t, other).expect(200);
    const mm = await complete(field, t.fileId, sha256(body)).expect(409);
    expect(mm.body.error.details.reason).toBe('HASH_MISMATCH');
    const wrongClaim = await complete(field, t.fileId, sha256(other)).expect(409);
    expect(wrongClaim.body.error.details.reason).toBe('HASH_MISMATCH');

    const text = Buffer.from('this is not a picture');
    const r = await (async () => {
      const tt = (
        await presign(field, {
          purpose: 'VISIT_PHOTO',
          mime: 'image/jpeg',
          sizeBytes: text.length,
          sha256: sha256(text),
        }).expect(200)
      ).body.data as Ticket;
      await put(tt, text).expect(200);
      return (await complete(field, tt.fileId, sha256(text)).expect(200)).body.data as { id: string; status: string };
    })();
    expect(r.status).toBe('REJECTED');
    const audit = await h.owner.auditLog.findFirst({
      where: { tenantId: A.tenantId, action: 'file.rejected', entityId: r.id },
    });
    expect(audit).not.toBeNull();

    const eicar = plainJpeg('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*');
    const q = await upload(field, eicar);
    expect(q.status).toBe('QUARANTINED');
    const dl = await h.http().post(`${api}/files/${q.id}/presign-download`).set(field.headers).expect(409);
    expect(dl.body.error.details.reason).toBe('NOT_READY');
  });

  it('EXIF: capture time / place far from what the phone said → flags (never blocks); duplicate hash flag', async () => {
    const photo = jpegWithExif({ takenAt: '2026-12-21T10:00:00', lat: 19.9975, lng: 73.7898 });
    const ok = await upload(field, photo, { capturedAt: '2026-12-21T04:32:00Z', lat: 19.998, lng: 73.79 });
    expect(ok.status).toBe('READY');
    expect(ok.flags).toEqual([]);
    expect(ok.exif).toMatchObject({ takenAt: '2026-12-21T10:00:00' });
    const far = jpegWithExif({ takenAt: '2026-12-20T18:00:00', lat: 18.52, lng: 73.85, pad: 'x' });
    const flagged = await upload(field, far, { capturedAt: '2026-12-21T04:30:00Z', lat: 19.9975, lng: 73.7898 });
    expect(flagged.status).toBe('READY');
    expect(flagged.flags.sort()).toEqual(['EXIF_LOCATION_MISMATCH', 'EXIF_TIME_MISMATCH']);
    // the same bytes uploaded again (another file id, no parent) → DUPLICATE_HASH
    const dup = await upload(field, photo);
    expect(dup.flags).toContain('DUPLICATE_HASH');
  });

  it('access follows the parent: customer photo seen by the manager (scope), not by another tenant', async () => {
    const body = plainJpeg('outlet');
    const t = (
      await presign(field, {
        purpose: 'CUSTOMER_PHOTO',
        mime: 'image/jpeg',
        sizeBytes: body.length,
        sha256: sha256(body),
        parent: { type: 'customer', id: A.customerIds[0] },
      }).expect(200)
    ).body.data as Ticket;
    await put(t, body).expect(200);
    await complete(field, t.fileId, sha256(body)).expect(200);
    const seen = await h.http().get(`${api}/files/${t.fileId}`).set(mgr.headers).expect(200);
    expect(seen.body.data.parent).toEqual({ type: 'customer', id: A.customerIds[0] });
    await h.http().post(`${api}/files/${t.fileId}/presign-download`).set(admin.headers).expect(200);
    // another organization: invisible (404), cannot complete it, cannot claim the id
    await h.http().get(`${api}/files/${t.fileId}`).set(fieldB.headers).expect(404);
    await h.http().post(`${api}/files/${t.fileId}/presign-download`).set(fieldB.headers).expect(404);
    await complete(fieldB, t.fileId, sha256(body)).expect(404);
    const steal = await presign(fieldB, {
      fileId: t.fileId,
      purpose: 'CUSTOMER_PHOTO',
      mime: 'image/jpeg',
      sizeBytes: body.length,
      sha256: sha256(body),
    }).expect(403);
    expect(steal.body.error.details.reason).toBe('FILE_NOT_OWNED');
    // a parent record of another organization / not visible → 404
    await presign(fieldB, {
      purpose: 'CUSTOMER_PHOTO',
      mime: 'image/jpeg',
      sizeBytes: 5,
      sha256: sha256(Buffer.from('12345')),
      parent: { type: 'customer', id: A.customerIds[0] },
    }).expect(404);
    // the manager may not complete someone else's upload
    await complete(mgr, t.fileId, sha256(body)).expect(404);
  });

  it('a file without parent is private to its owner', async () => {
    const meta = await upload(field, plainJpeg('private'));
    await h.http().get(`${api}/files/${meta.id}`).set(mgr.headers).expect(404);
    await h.http().get(`${api}/files/${meta.id}`).set(admin.headers).expect(404);
  });

  it('blob links: tampered / wrong method tokens refused', async () => {
    const meta = await upload(field, plainJpeg('blob'));
    const dl = (await h.http().post(`${api}/files/${meta.id}/presign-download`).set(field.headers).expect(200)).body
      .data;
    const token = (dl.url as string).split('/').pop()!;
    await h
      .http()
      .put(`${api}/files/blob/${token}`)
      .set('Content-Type', 'image/jpeg')
      .send(Buffer.from('x'))
      .expect(403);
    await h
      .http()
      .get(`${api}/files/blob/${token.slice(0, -2)}xx`)
      .expect(403);
    await h.http().get(`${api}/files/blob/not-a-token`).expect(403);
  });

  it('sensitive purpose download is audited (file.download)', async () => {
    const body = plainJpeg('selfie');
    const t = (
      await presign(field, {
        purpose: 'ATTENDANCE_SELFIE',
        mime: 'image/jpeg',
        sizeBytes: body.length,
        sha256: sha256(body),
      }).expect(200)
    ).body.data as Ticket;
    await put(t, body).expect(200);
    await complete(field, t.fileId, sha256(body)).expect(200);
    await h.http().post(`${api}/files/${t.fileId}/presign-download`).set(field.headers).expect(200);
    const a = await h.owner.auditLog.findFirst({
      where: { tenantId: A.tenantId, action: 'file.download', entityId: t.fileId },
    });
    expect(a).not.toBeNull();
  });

  it('storage limit of the plan (storage_gb) → STORAGE_LIMIT_EXCEEDED; usage counts stored bytes', async () => {
    const used = await withTenantTx(h.owner, A.tenantId, (tx) => storedBytes(tx));
    expect(used).toBeGreaterThan(0);
    await h.owner.tenantEntitlementOverride.upsert({
      where: { tenantId_featureKey: { tenantId: A.tenantId, featureKey: 'storage_gb' } },
      create: { tenantId: A.tenantId, featureKey: 'storage_gb', limitValue: 0, unlimited: false, reason: 'test' },
      update: { limitValue: 0, unlimited: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const r = await presign(field, {
      purpose: 'VISIT_PHOTO',
      mime: 'image/jpeg',
      sizeBytes: 100,
      sha256: sha256(Buffer.from('q')),
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('STORAGE_LIMIT_EXCEEDED');
    expect(r.body.error.details).toMatchObject({ limitMb: 0 });
    await h.owner.tenantEntitlementOverride.delete({
      where: { tenantId_featureKey: { tenantId: A.tenantId, featureKey: 'storage_gb' } },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
  });

  it('offline references: workflow / record evidence with an unknown id → PENDING_UPLOAD owned by the actor; job marks MISSING', async () => {
    const { FilesService } = await import('../../src/files/files.service.js');
    const svc = h.app.get(FilesService);
    const id = randomUUID();
    const r = await withTenantTx(h.owner, A.tenantId, (tx) =>
      svc.reference(tx, A.tenantId, A.userId, [id], 'CUSTOMER_PHOTO', { type: 'customer', id: A.customerIds[1]! }),
    );
    expect(r.pending).toBe(true);
    const row = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'PENDING_UPLOAD', ownerUserId: A.userId, parentType: 'customer' });
    // someone else referencing the same id → FILE_NOT_OWNED
    await expect(
      withTenantTx(h.owner, A.tenantId, (tx) =>
        svc.reference(tx, A.tenantId, A.managerId, [id], 'CUSTOMER_PHOTO', null),
      ),
    ).rejects.toMatchObject({ details: { reason: 'FILE_NOT_OWNED' } });
    // another organization naming the id → invisible → FILE_NOT_OWNED, nothing created there
    await expect(
      withTenantTx(h.owner, B.tenantId, (tx) => svc.reference(tx, B.tenantId, B.userId, [id], 'CUSTOMER_PHOTO', null)),
    ).rejects.toMatchObject({ details: { reason: 'FILE_NOT_OWNED' } });
    // the owner uploads later (resume of the reference)
    const body = plainJpeg('late');
    const t = (
      await presign(field, {
        fileId: id,
        purpose: 'CUSTOMER_PHOTO',
        mime: 'image/jpeg',
        sizeBytes: body.length,
        sha256: sha256(body),
      }).expect(200)
    ).body.data as Ticket;
    await put(t, body).expect(200);
    expect((await complete(field, id, sha256(body)).expect(200)).body.data.status).toBe('READY');
    // an old reference never uploaded → MISSING after files.pendingUploadHours
    const stale = randomUUID();
    await withTenantTx(h.owner, A.tenantId, (tx) =>
      svc.reference(tx, A.tenantId, A.userId, [stale], 'VISIT_PHOTO', null),
    );
    await h.owner.fileMetadata.update({
      where: { id: stale },
      data: { createdAt: new Date(Date.now() - 80 * 3_600_000) },
    });
    const job = h.app.get(FieldMaintenanceJob);
    const totals = await job.runTenant(A.tenantId, { only: ['filesPending'] });
    expect(totals.filesMissing).toBeGreaterThanOrEqual(1);
    expect((await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: stale } })).status).toBe('MISSING');
  });

  it('files.maintenance purges objects of deleted files (metadata kept)', async () => {
    const meta = await upload(field, plainJpeg('to purge'));
    const row = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: meta.id } });
    expect(existsSync(path.resolve('.local/files', row.storageKey))).toBe(true);
    await h.owner.fileMetadata.update({ where: { id: meta.id }, data: { deletedAt: new Date() } });
    const r = await h.app.get(FilesMaintenanceJob).runTenant(A.tenantId);
    expect(r.filesPurged).toBeGreaterThanOrEqual(1);
    const after = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: meta.id } });
    expect(after.purgedAt).not.toBeNull();
    expect(after.status).toBe('DELETED');
    expect(existsSync(path.resolve('.local/files', row.storageKey))).toBe(false);
    await h.http().get(`${api}/files/${meta.id}`).set(field.headers).expect(404);
  });

  it('review L3: a file attached to no record is removed after files.orphanDays (object purged on the same run)', async () => {
    const young = await upload(field, plainJpeg('orphan young'));
    const old = await upload(field, plainJpeg('orphan old'));
    await h.owner.fileMetadata.update({
      where: { id: old.id },
      data: { createdAt: new Date(Date.now() - 8 * 86_400_000) },
    });
    const r = await h.app.get(FilesMaintenanceJob).runTenant(A.tenantId);
    expect(r.filesOrphaned).toBeGreaterThanOrEqual(1);
    const o = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: old.id } });
    expect(o.status).toBe('DELETED');
    expect(o.purgedAt).not.toBeNull(); // orphans (order 5) run before purge (order 10)
    expect((await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: young.id } })).status).toBe('READY');
  });

  it('workflow evidence and form file fields take real file ids (other organization → refused)', async () => {
    // a READY file of tenant B named by tenant A's evidence → FILE_NOT_OWNED (RLS hides it)
    const bFile = await upload(fieldB, plainJpeg('tenant b'));
    const { FilesService } = await import('../../src/files/files.service.js');
    const svc = h.app.get(FilesService);
    await expect(
      withTenantTx(h.owner, A.tenantId, (tx) =>
        svc.reference(tx, A.tenantId, A.userId, [bFile.id], 'ENTITY_ATTACHMENT', null),
      ),
    ).rejects.toMatchObject({ details: { reason: 'FILE_NOT_OWNED' } });
    // rejected file cannot be referenced
    const text = Buffer.from('nope');
    const tt = (
      await presign(field, {
        purpose: 'VISIT_PHOTO',
        mime: 'image/jpeg',
        sizeBytes: text.length,
        sha256: sha256(text),
      }).expect(200)
    ).body.data as Ticket;
    await put(tt, text).expect(200);
    await complete(field, tt.fileId, sha256(text)).expect(200);
    await expect(
      withTenantTx(h.owner, A.tenantId, (tx) =>
        svc.reference(tx, A.tenantId, A.userId, [tt.fileId], 'VISIT_PHOTO', null),
      ),
    ).rejects.toMatchObject({ details: { reason: 'FILE_NOT_USABLE' } });
  });
});
