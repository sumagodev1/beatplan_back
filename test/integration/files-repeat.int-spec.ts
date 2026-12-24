import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject, vi } from 'vitest';
import { AuditService } from '../../src/common/audit/audit.service.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { FilesMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { plainJpeg, sha256 } from '../support/files.js';
import { createHarness, describeDb, type Harness, login, seedTestTenant, type Session } from '../support/harness.js';

const api = '/api/v1';
const query = pg.Client.prototype.query as unknown as (...a: unknown[]) => unknown;

/**
 * An upload whose answer or transaction is lost. The client writes to a staging key, as with S3 (the local driver has
 * none, so the tests give it one): the bytes there are the only copy until the database says READY.
 */
describeDb('Upload finished, sent again', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let s: Session;
  let sql: pg.Client;
  let storage: FileStorageAdapter;

  const row = (id: string) => h.owner.fileMetadata.findUniqueOrThrow({ where: { id } });
  const staging = async (id: string) => `${(await row(id)).storageKey}.upload`;
  const presign = (body: Buffer, extra: object = {}, headers: object = {}) =>
    h
      .http()
      .post(`${api}/files/presign-upload`)
      .set({ ...s.headers, ...headers })
      .send({ purpose: 'VISIT_PHOTO', mime: 'image/jpeg', sizeBytes: body.length, sha256: sha256(body), ...extra });
  const complete = (id: string, body: Buffer, headers: object = {}) =>
    h
      .http()
      .post(`${api}/files/${id}/complete`)
      .set({ ...s.headers, ...headers })
      .send({ sha256: sha256(body) });
  /** The client's PUT to the staging key is done, `complete` not yet sent. */
  const uploaded = async (): Promise<{ id: string; body: Buffer }> => {
    const body = plainJpeg(randomUUID());
    const id = randomUUID();
    await presign(body, { fileId: id }).expect(200);
    await storage.put(await staging(id), body, 'image/jpeg');
    return { id, body };
  };
  const kill = () =>
    sql.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND usename = $1`,
      [new URL(inject('appUrl')).username],
    );
  /** No answer to the COMMIT of the transaction that sent `marker`; `saved` says what the database did with it. */
  const loseCommit = (marker: RegExp, saved: boolean) => {
    const armed = new WeakSet<object>();
    const state = { lost: 0 };
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...a: unknown[]) {
      const text = typeof a[0] === 'string' ? a[0] : ((a[0] as { text?: string } | null)?.text ?? '');
      if (!state.lost && marker.test(text)) armed.add(this);
      if (state.lost || !armed.has(this) || text !== 'COMMIT') return query.apply(this, a) as never;
      state.lost++;
      return Promise.resolve(query.apply(this, saved ? a : ['ROLLBACK'])).then(() => {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      }) as never;
    });
    return state;
  };
  const UPDATE = /UPDATE "public"."file_metadata"/;
  const outcome = (r: { status: number; body: { error?: { retryable: boolean; details?: { reason: string } } } }) => [
    r.status,
    r.body.error?.details?.reason,
    r.body.error?.retryable,
  ];

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'UPL');
    s = await login(h, A.code);
    storage = h.app.get(FileStorageAdapter);
    sql = new pg.Client({ connectionString: inject('ownerUrl') });
    await sql.connect();
  }, 120_000);
  beforeEach(() => {
    vi.spyOn(storage, 'uploadKey').mockImplementation((key) => `${key}.upload`);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await sql?.end();
    await h?.close();
  });

  it('the connection breaks before the commit: the uploaded bytes are still there, the repetition answers READY', async () => {
    const f = await uploaded();
    const put = storage.put.bind(storage);
    vi.spyOn(storage, 'put').mockImplementationOnce(async (...a) => {
      await put(...a);
      await kill();
    });
    expect(outcome(await complete(f.id, f.body))).toEqual([503, 'SERVER_BUSY', true]);
    expect((await row(f.id)).status).toBe('PENDING_UPLOAD');
    expect(await storage.head(await staging(f.id))).toEqual({ sizeBytes: f.body.length });
    expect((await complete(f.id, f.body).expect(200)).body.data.status).toBe('READY');
    expect(await storage.head(await staging(f.id))).toBeNull();
    expect(await storage.read((await row(f.id)).storageKey)).toEqual(f.body);
  });

  it.each([
    ['rolled back', false, 'PENDING_UPLOAD'],
    ['saved', true, 'READY'],
  ])('no answer to the COMMIT, %s: "send again", and the repetition answers READY', async (_, saved, status) => {
    for (const headers of [{}, { 'Idempotency-Key': randomUUID() }]) {
      const f = await uploaded();
      const c = loseCommit(UPDATE, saved);
      const lost = await complete(f.id, f.body, headers);
      expect([c.lost, ...outcome(lost)]).toEqual([1, 503, 'RESULT_UNKNOWN', true]);
      const before = await row(f.id);
      expect(before.status).toBe(status);
      // nobody knows yet: the bytes stay
      expect(await storage.head(await staging(f.id))).not.toBeNull();
      const again = await complete(f.id, f.body, headers).expect(200);
      expect(again.body.data).toMatchObject({ id: f.id, status: 'READY', sha256: sha256(f.body) });
      const after = await row(f.id);
      if (saved) expect(after.completedAt).toEqual(before.completedAt);
      expect(await storage.head(await staging(f.id))).toBeNull();
      expect(await storage.read(after.storageKey)).toEqual(f.body);
    }
  });

  it('a file that is too large: removed after the commit only, refused once', async () => {
    const f = await uploaded();
    const head = storage.head.bind(storage);
    const huge = () => vi.spyOn(storage, 'head').mockResolvedValueOnce({ sizeBytes: 1e9 });
    const audit = h.app.get(AuditService);
    const record = audit.record.bind(audit);
    vi.spyOn(audit, 'record').mockImplementationOnce(async (...a) => {
      await kill();
      return record(...a);
    });
    huge();
    expect(outcome(await complete(f.id, f.body))).toEqual([503, 'SERVER_BUSY', true]);
    expect(await head(await staging(f.id))).not.toBeNull();
    huge();
    for (let i = 0; i < 3; i++) expect((await complete(f.id, f.body).expect(200)).body.data.status).toBe('REJECTED');
    expect(await head(await staging(f.id))).toBeNull();
    expect(await h.owner.auditLog.count({ where: { action: 'file.rejected', entityId: f.id } })).toBe(1);
  });

  it('the store refuses the removal: the file is READY all the same, the clean-up job removes both objects', async () => {
    const f = await uploaded();
    vi.spyOn(storage, 'delete').mockRejectedValueOnce(new Error('store is down'));
    expect((await complete(f.id, f.body).expect(200)).body.data.status).toBe('READY');
    const key = await staging(f.id);
    expect(await storage.head(key)).not.toBeNull();
    await h.owner.fileMetadata.update({ where: { id: f.id }, data: { retainUntil: new Date(Date.now() - 1000) } });
    await h.app.get(FilesMaintenanceJob).runTenant(A.tenantId);
    expect((await row(f.id)).purgedAt).not.toBeNull();
    expect([await storage.head(key), await storage.head(key.replace('.upload', ''))]).toEqual([null, null]);
  });

  it('ten at the same moment: one completion', async () => {
    const f = await uploaded();
    const put = vi.spyOn(storage, 'put');
    const r = await Promise.all(Array.from({ length: 10 }, () => complete(f.id, f.body)));
    expect(r.map((x) => [x.status, x.body.data?.status as string])).toEqual(
      Array.from({ length: 10 }, () => [200, 'READY']),
    );
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('a link asked for without a file id: the key names the file, a repetition makes no second one', async () => {
    const body = plainJpeg(randomUUID());
    const files = () => h.owner.fileMetadata.count({ where: { tenantId: A.tenantId, sha256: sha256(body) } });
    const key = { 'Idempotency-Key': randomUUID() };
    const c = loseCommit(UPDATE, true);
    expect([outcome(await presign(body, {}, key)), c.lost]).toEqual([[503, 'RESULT_UNKNOWN', true], 1]);
    vi.restoreAllMocks();
    const t = (await presign(body, {}, key).expect(200)).body.data as { fileId: string; status: string };
    expect(t.status).toBe('PENDING_UPLOAD');
    expect(await files()).toBe(1);
    // another key is another file; another user with the same key too
    expect((await presign(body, {}, { 'Idempotency-Key': randomUUID() }).expect(200)).body.data.fileId).not.toBe(
      t.fileId,
    );
    const plain = createHash('sha256').update(key['Idempotency-Key']).digest('hex');
    expect(t.fileId.replaceAll('-', '')).not.toBe(plain.slice(0, 32));
    // without key and id nothing can recognise the repetition: the answer does not invite to it
    loseCommit(UPDATE, true);
    expect(outcome(await presign(body))).toEqual([503, 'RESULT_UNKNOWN', false]);
  });
});
