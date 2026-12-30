import { randomUUID } from 'node:crypto';
import { logger } from '../../src/common/logging/logger.js';
import { plainJpeg, sha256 } from '../support/files.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  syncOp,
  webLogin,
} from '../support/harness.js';

/**
 * P11-C82: two people use one phone within seconds. Work that names its person (`forUserId`) is never stored as the
 * work of somebody else who is signed in now.
 */
describeDb('Phase 11 — work from a phone names its person', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let me: Session;
  let agreed: { disclosureVersion: string; policyHash: string };
  let routeText: string;
  const taskId = randomUUID();

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P11OWN');
    me = await login(h, A.code);
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, object>;
    const gps = { trackingDays: 'ALL_DAYS', trackingStart: '00:00', trackingEnd: '23:59', workWindowOnly: false };
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...pd, gps: { ...pd.gps, ...gps } }, configVersion: { increment: 1 } },
    });
    const { consent } = (await h.http().get('/api/v1/mobile/tracking/config').set(me.headers).expect(200)).body.data;
    const { disclosureVersion, policyHash } = consent as { disclosureVersion: string; policyHash: string };
    agreed = { disclosureVersion, policyHash };
    await send('/mobile/tracking/consent', agreed).expect(200);
    const sharing = await h.http().get('/api/v1/mobile/tracking/route-sharing').set(me.headers).expect(200);
    routeText = sharing.body.data.textVersion as string;
    await h.owner.task.create({
      data: {
        id: taskId,
        tenantId: A.tenantId,
        batchId: randomUUID(),
        title: 'Front shelf',
        categoryCode: 'GENERAL',
        dueAt: new Date(Date.now() + 86_400_000),
        assigneeUserId: A.userId,
        status: 'OPEN',
      },
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });

  const send = (path: string, body: object, key: string = randomUUID()) =>
    h
      .http()
      [path.endsWith('/confirm') ? 'patch' : 'post'](`/api/v1${path}`)
      .set({ ...me.headers, 'Idempotency-Key': key })
      .send(body);

  const photo = plainJpeg(randomUUID());
  const batchId = randomUUID();
  const fileId = randomUUID();
  const operation = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Named person' } });
  const consents = () => h.owner.locationDisclosureAcceptance.count({ where: { tenantId: A.tenantId } });
  /** The person has not agreed yet */
  const notAgreed = async () => {
    await h.owner.locationDisclosureAcceptance.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.user.update({
      where: { id: A.userId },
      data: { locationDisclosureAcceptedAt: null, locationDisclosureVersion: null },
    });
  };
  /** What a phone keeps and sends later: name, route, body, records it made, state before */
  const requests: [string, string, () => object, () => Promise<number>, (() => Promise<void>)?][] = [
    [
      'position batch',
      '/mobile/tracking/batches',
      () => ({
        batchId,
        deviceTime: new Date().toISOString(),
        samples: [
          { recordedAt: new Date(Date.now() - 60_000).toISOString(), lat: 19.9976, lng: 73.7899, accuracyM: 10 },
        ],
      }),
      () => h.owner.trackingBatchReceipt.count({ where: { batchId } }),
    ],
    [
      'sync push',
      '/mobile/sync/push',
      () => ({ operations: [operation] }),
      () =>
        h.owner.processedSyncOperation.count({ where: { tenantId: A.tenantId, operationId: operation.operationId } }),
    ],
    [
      'start of an upload',
      '/files/presign-upload',
      () => ({ fileId, purpose: 'VISIT_PHOTO', mime: 'image/jpeg', sizeBytes: photo.length, sha256: sha256(photo) }),
      () => h.owner.fileMetadata.count({ where: { id: fileId } }),
    ],
    [
      'tracking consent',
      '/mobile/tracking/consent',
      () => ({ ...agreed, deviceAcceptedAt: new Date().toISOString() }),
      consents,
      notAgreed,
    ],
    [
      'location disclosure',
      '/mobile/me/location-disclosure',
      () => ({ accepted: true, textVersion: agreed.disclosureVersion }),
      consents,
      notAgreed,
    ],
    [
      'answer about route sharing',
      '/mobile/tracking/route-sharing',
      () => ({ accepted: false, textVersion: routeText, answeredAt: new Date().toISOString() }),
      () => h.owner.routeSharingConsent.count({ where: { tenantId: A.tenantId } }),
    ],
    [
      'profile confirmation',
      '/mobile/profile/confirm',
      () => ({ name: 'Named Person', clientId: randomUUID() }),
      () => h.owner.user.count({ where: { tenantId: A.tenantId, name: 'Named Person' } }),
    ],
    [
      'task comment',
      `/mobile/tasks/${taskId}/comments`,
      () => ({ body: 'Shelf is done', clientId: randomUUID() }),
      () => h.owner.taskHistory.count({ where: { taskId, kind: 'COMMENT', actorUserId: A.userId } }),
    ],
  ];

  it('the server says that it knows the field: the phone sends it only then', async () => {
    const r = await h.http().get('/api/v1/mobile/bootstrap').set(me.headers).expect(200);
    expect(r.body.data.capabilities).toContain('FOR_USER_ID');
  });

  it.each(requests)(
    '%s: refused for somebody else, nothing stored, no id used up; then stored for its person',
    async (_name, path, make, stored, before) => {
      await before?.();
      const warn = vi.spyOn(logger, 'warn');
      const key = randomUUID();
      const body = make();
      const r = await send(path, { ...body, forUserId: A.managerId }, key);
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({ code: 'PERSON_MISMATCH', retryable: false });
      expect(await stored()).toBe(0);
      expect(await h.owner.idempotencyRecord.count({ where: { tenantId: A.tenantId, key } })).toBe(0);
      // logged with who and where, never with what the request held
      const lines = warn.mock.calls.filter((c) => (c[0] as { forUserId?: string }).forUserId);
      expect(lines).toEqual([[{ path: `/api/v1${path}`, forUserId: A.managerId }, 'work of another person refused']]);
      warn.mockRestore();

      // the same request with the same ids, now as its person (upper case is the same id)
      const own = await send(path, { ...body, forUserId: A.userId.toUpperCase() }, key).expect(200);
      expect(JSON.stringify(own.body.data)).not.toMatch(/DUPLICATE|BLOCKED|REJECTED/);
      expect(await stored()).toBe(1);
      // an answer that is stored already is not given to work of somebody else either
      expect((await send(path, { ...body, forUserId: A.managerId }, key)).body.error?.code).toBe('PERSON_MISMATCH');
      // and an app that begins to name the person repeats its request without a conflict
      const again = await send(path, body, key).expect(200);
      expect(again.headers['idempotent-replayed']).toBe('true');
    },
  );

  it.each(requests)('%s: a person that is not an id is a fault of the request', async (_name, path, make) => {
    for (const forUserId of ['somebody', 7, null]) {
      const r = await send(path, { ...make(), forUserId });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('a comment from the web that names a person is compared as well: the field is never taken and ignored', async () => {
    const web = await webLogin(h, A.code, A.adminEmail);
    const r = await h
      .http()
      .post(`/api/v1/admin/tasks/${taskId}/comments`)
      .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
      .send({ body: 'From the office', forUserId: A.userId });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PERSON_MISMATCH');
    expect(await h.owner.taskHistory.count({ where: { taskId, comment: 'From the office' } })).toBe(0);
  });
});
