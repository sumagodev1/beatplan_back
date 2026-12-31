import { createHash, randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { lockUser } from '../../src/people/employee-profile.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { outsideTx } from '../../src/prisma/tx-scope.js';
import { DisclosureService } from '../../src/rbac/disclosure.service.js';
import { TrackingService } from '../../src/tracking/tracking.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  webLogin,
} from '../support/harness.js';
import { ClientRequests } from '../../src/common/idempotency/client-requests.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { FilesMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { MobileIssuesController } from '../../src/planning/replanning-issues.controller.js';
import { IDEMPOTENT } from '../../src/common/decorators/route-flags.js';
import { TasksController } from '../../src/tasks/tasks.controller.js';

const api = '/api/v1';

/** What the phone keeps in a queue and sends again until an answer comes: a repetition changes nothing. */
describeDb('Consent and profile confirmation sent more than once', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let s: Session;

  const send = (method: 'post' | 'patch', path: string, body: object, key?: string) =>
    h
      .http()
      [method](`${api}/mobile${path}`)
      .set({ ...s.headers, ...(key ? { 'Idempotency-Key': key } : {}) })
      .send(body);
  const audits = (action: string) => h.owner.auditLog.count({ where: { tenantId: A.tenantId, action } });
  const consents = () =>
    h.owner.locationDisclosureAcceptance.findMany({ where: { userId: A.userId }, orderBy: { acceptedAt: 'asc' } });

  beforeEach(async () => {
    A = await seedTestTenant(h, 'PQR');
    s = await login(h, A.code);
    await h.owner.locationDisclosureAcceptance.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.user.update({
      where: { id: A.userId },
      data: { locationDisclosureAcceptedAt: null, locationDisclosureVersion: null, profileConfirmedAt: null },
    });
  });
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('tracking consent: one record with the time of the first request, also for ten at the same moment', async () => {
    const config = (await h.http().get(`${api}/mobile/tracking/config`).set(s.headers).expect(200)).body.data;
    const c = config.consent as { disclosureVersion: string | null; policyHash: string };
    const body = { disclosureVersion: c.disclosureVersion ?? 'v1', policyHash: c.policyHash };
    // the first request takes its time between reading the state and writing the record
    const tracking = h.app.get(TrackingService);
    const record = tracking.record.bind(tracking);
    vi.spyOn(tracking, 'record').mockImplementationOnce(async (...a) => {
      await new Promise((done) => setTimeout(done, 400));
      return record(...a);
    });
    const at = await Promise.all(Array.from({ length: 10 }, () => send('post', '/tracking/consent', body)));
    expect(at.map((r) => r.status)).toEqual(Array.from({ length: 10 }, () => 200));
    const [first, ...more] = await consents();
    expect(more).toEqual([]);
    // later, with a key and without one
    const key = randomUUID();
    for (const k of [key, key, undefined])
      expect((await send('post', '/tracking/consent', body, k).expect(200)).body.data).toMatchObject({
        accepted: true,
        acceptedAt: first!.acceptedAt.toISOString(),
      });
    expect((await consents()).map((x) => x.id)).toEqual([first!.id]);
    expect(await audits('tracking.consent_accepted')).toBe(1);
    const u = await h.owner.user.findUniqueOrThrow({ where: { id: A.userId } });
    expect(u.locationDisclosureAcceptedAt).toEqual(first!.acceptedAt);
  });

  it('location disclosure: the same through the older route', async () => {
    const version = await h.app.get(DisclosureService).currentVersion();
    const body = { accepted: true, textVersion: version ?? 'v1' };
    const r = await Promise.all(Array.from({ length: 10 }, () => send('post', '/me/location-disclosure', body)));
    expect(r.map((x) => x.status)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(new Set(r.map((x) => x.body.data.acceptedAt as string)).size).toBe(1);
    expect(await consents()).toHaveLength(1);
  });

  it('location disclosure: the same text under a changed tracking policy is a new consent', async () => {
    const version = await h.app.get(DisclosureService).currentVersion();
    const body = { accepted: true, textVersion: version ?? 'v1' };
    const agree = async () => (await send('post', '/me/location-disclosure', body).expect(200)).body.data as object;
    const accepted = async () =>
      (await h.http().get(`${api}/mobile/tracking/config`).set(s.headers).expect(200)).body.data.consent
        .accepted as boolean;
    const a = await agree();
    expect(await agree()).toEqual(a);
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, object>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: { ...pd, gps: { ...pd.gps, trackingEnd: '17:11' } },
        configVersion: { increment: 1 },
      },
    });
    expect(await accepted()).toBe(false);
    const b = await agree();
    expect(b).not.toEqual(a);
    expect(await accepted()).toBe(true);
    expect(await agree()).toEqual(b);
    const rows = await consents();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.policyHash)).size).toBe(2);
  });

  it('while a person is locked, rows that name this person can still be written', async () => {
    await h.app.get(PrismaService).withTenant(A.tenantId, async (tx) => {
      await lockUser(tx, A.userId);
      await outsideTx(() =>
        h.owner.$transaction(async (other) => {
          await other.$executeRaw`SET LOCAL lock_timeout = '1s'`;
          // what an INSERT with a foreign key on this person asks for
          await other.$queryRaw`SELECT 1 FROM users WHERE id = ${A.userId}::uuid FOR KEY SHARE`;
        }),
      );
    });
  });

  it('profile confirmation: one confirmation, one correction request, told once', async () => {
    const body = { name: 'Asha K', correction: { fields: ['manager', 'designationCode'], note: 'Please check' } };
    const r = await Promise.all(Array.from({ length: 5 }, () => send('patch', '/profile/confirm', body)));
    expect(r.map((x) => x.status)).toEqual(Array.from({ length: 5 }, () => 200));
    const again = await send('patch', '/profile/confirm', body, randomUUID()).expect(200);
    for (const x of r) expect(x.body.data).toEqual(again.body.data);
    expect(await audits('user.profile_confirmed')).toBe(1);
    const told = { tenantId: A.tenantId, eventType: 'employee.correction_requested' };
    expect(await h.owner.outboxEvent.count({ where: told })).toBe(1);
    // something new is still something new
    await send('patch', '/profile/confirm', { correction: { fields: ['manager'], note: 'Other' } }).expect(200);
    expect(await h.owner.outboxEvent.count({ where: told })).toBe(2);
  });

  it('a late repetition with its key does not bring the old name back', async () => {
    const key = randomUUID();
    await send('patch', '/profile/confirm', { name: 'Typed offline' }, key).expect(200);
    await h.owner.user.update({ where: { id: A.userId }, data: { name: 'Corrected by HR' } });
    await send('patch', '/profile/confirm', { name: 'Typed offline' }, key).expect(200);
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: A.userId } })).name).toBe('Corrected by HR');
  });

  describe('the moment on the phone', () => {
    const H = 3_600_000;
    const before = (ms: number) => new Date(Date.now() - ms).toISOString();
    const lastAudit = (action: string) =>
      h.owner.auditLog.findFirstOrThrow({ where: { tenantId: A.tenantId, action }, orderBy: { createdAt: 'desc' } });
    const consentBody = async () => {
      const c = (await h.http().get(`${api}/mobile/tracking/config`).set(s.headers).expect(200)).body.data.consent;
      return { disclosureVersion: c.disclosureVersion as string, policyHash: c.policyHash as string };
    };
    let published: { version: string; publishedAt: Date }[] = [];
    beforeEach(async () => {
      // text and account are ten days old
      published = await h.owner.locationDisclosure.findMany({ select: { version: true, publishedAt: true } });
      await h.owner.locationDisclosure.updateMany({ data: { publishedAt: before(240 * H) } });
      await h.owner.user.update({ where: { id: A.userId }, data: { createdAt: before(240 * H) } });
    });
    afterEach(async () => {
      for (const { version, publishedAt } of published)
        await h.owner.locationDisclosure.update({ where: { version }, data: { publishedAt } });
    });

    it('tracking consent given offline: both times, the server time is the official one, the first ones stay', async () => {
      const at = before(50 * H);
      const body = await consentBody();
      const t0 = Date.now();
      const r = (await send('post', '/tracking/consent', { ...body, deviceAcceptedAt: at }).expect(200)).body.data;
      expect(r).toMatchObject({ accepted: true, deviceAcceptedAt: at });
      expect(Date.parse(r.acceptedAt as string)).toBeGreaterThanOrEqual(t0);
      const audit = await lastAudit('tracking.consent_accepted');
      expect(audit.after).toMatchObject({ acceptedAt: r.acceptedAt, deviceAcceptedAt: at });
      expect(audit.metadata).toMatchObject({ deviceClock: { sent: at, refused: null } });
      const again = await send('post', '/tracking/consent', { ...body, deviceAcceptedAt: before(H) }).expect(200);
      expect(again.body.data).toEqual(r);
      expect(await consents()).toHaveLength(1);
    });

    it.each([
      ['in the future', -H, 'FUTURE'],
      ['before the text existed', 300 * H, 'TOO_EARLY'],
    ])(
      'a moment %s: the consent counts, the moment is not taken but told in the audit entry',
      async (_, ms, refused) => {
        const at = before(ms);
        const consent = await send('post', '/tracking/consent', { ...(await consentBody()), deviceAcceptedAt: at });
        expect([consent.status, consent.body.data.accepted, consent.body.data.deviceAcceptedAt]).toEqual([
          200,
          true,
          null,
        ]);
        expect((await consents()).map((c) => c.deviceAcceptedAt)).toEqual([null]);
        const audit = await lastAudit('tracking.consent_accepted');
        expect(audit.after).toMatchObject({ deviceAcceptedAt: null });
        expect(audit.metadata).toMatchObject({ deviceClock: { sent: at, refused } });
      },
    );

    it('a clock that is fast by less than the allowed difference of the organization is taken', async () => {
      const at = before(-5 * 60_000);
      const r = await send('post', '/tracking/consent', { ...(await consentBody()), deviceAcceptedAt: at });
      expect(r.body.data.deviceAcceptedAt).toBe(at);
    });

    it('location disclosure and profile confirmation: the same', async () => {
      const at = before(50 * H);
      const version = await h.app.get(DisclosureService).currentVersion();
      const d = { accepted: true, textVersion: version ?? 'v1', deviceAcceptedAt: at };
      const a = (await send('post', '/me/location-disclosure', d).expect(200)).body.data;
      expect(a.deviceAcceptedAt).toBe(at);
      expect((await send('post', '/me/location-disclosure', d).expect(200)).body.data).toEqual(a);
      expect((await consents()).map((c) => c.deviceAcceptedAt?.toISOString())).toEqual([at]);
      expect((await lastAudit('user.location_disclosure_accepted')).metadata).toMatchObject({
        deviceClock: { sent: at, refused: null },
      });

      const p = (await send('patch', '/profile/confirm', { name: 'Asha K', deviceConfirmedAt: at }).expect(200)).body
        .data;
      expect(p.deviceConfirmedAt).toBe(at);
      expect(Date.parse(p.profileConfirmedAt as string)).toBeGreaterThan(Date.parse(at));
      expect((await lastAudit('user.profile_confirmed')).after).toMatchObject({ deviceConfirmedAt: at });
      // a later correction does not move the first confirmation
      const later = { name: 'Asha Kale', deviceConfirmedAt: before(H) };
      expect((await send('patch', '/profile/confirm', later).expect(200)).body.data.deviceConfirmedAt).toBe(at);
    });

    it('phones that send no moment: as before', async () => {
      const r = await send('post', '/tracking/consent', await consentBody()).expect(200);
      expect(r.body.data).toMatchObject({ accepted: true, deviceAcceptedAt: null });
      expect((await lastAudit('tracking.consent_accepted')).metadata).not.toHaveProperty('deviceClock');
    });
  });

  describe('sent again after days (the server has forgotten the key)', () => {
    const forgetKeys = () => h.owner.idempotencyRecord.deleteMany({ where: { tenantId: A.tenantId } });

    it('profile confirmation: nothing comes back, neither the old name nor the resolved request', async () => {
      const clientId = randomUUID();
      const correction = { fields: ['manager'], note: 'Please check' };
      const body = { name: 'Typed offline', correction, clientId };
      const confirm = (b: object = body) => send('patch', '/profile/confirm', b, randomUUID());
      const first = (await confirm().expect(200)).body.data;
      expect(first.correctionRequest).toMatchObject({ status: 'OPEN', clientId });
      const profile = await h.owner.employeeProfile.findFirstOrThrow({ where: { userId: A.userId } });
      await h.owner.employeeProfile.update({
        where: { id: profile.id },
        data: {
          correctionRequest: { ...(profile.correctionRequest as object), status: 'RESOLVED', resolution: 'Done' },
        },
      });
      await h.owner.user.update({ where: { id: A.userId }, data: { name: 'Corrected by HR' } });
      await forgetKeys();
      const told = { tenantId: A.tenantId, eventType: 'employee.correction_requested' };
      const events = await h.owner.outboxEvent.count({ where: told });
      const again = (await confirm().expect(200)).body.data;
      expect(again.correctionRequest).toMatchObject({ status: 'RESOLVED', resolution: 'Done', clientId });
      expect((await h.owner.user.findUniqueOrThrow({ where: { id: A.userId } })).name).toBe('Corrected by HR');
      expect(await h.owner.outboxEvent.count({ where: told })).toBe(events);
      expect(await audits('user.profile_confirmed')).toBe(1);
      // the same id with something else is a mistake, a new id is a new request
      const other = await confirm({ ...body, name: 'Someone else' });
      expect([other.status, other.body.error.details?.reason, other.body.error.retryable]).toEqual([
        409,
        'CLIENT_ID_USED',
        false,
      ]);
      const next = (await confirm({ correction, clientId: randomUUID() }).expect(200)).body.data;
      expect(next.correctionRequest.status).toBe('OPEN');
    });

    it('task comment: posted once, found in the thread by its id, and a deleted one stays deleted', async () => {
      const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
      const categoryCode = (
        await h.owner.masterValue.findFirstOrThrow({ where: { tenantId: A.tenantId, list: { key: 'task_category' } } })
      ).code;
      const make = async () => {
        const dueAt = new Date(Date.now() + 86_400_000).toISOString();
        const r = await h
          .http()
          .post(`${api}/admin/tasks`)
          .set(admin.headers)
          .send({ title: 'Shelf', categoryCode, dueAt, assignees: { userIds: [A.userId] } });
        return r.body.data.tasks[0].id as string;
      };
      const [task, second] = [await make(), await make()];
      const clientId = randomUUID();
      const body = { body: 'Front shelf only', clientId };
      const post = (id = task, b: object = body, key?: string) => send('post', `/tasks/${id}/comments`, b, key);
      const rows = () => h.owner.taskHistory.findMany({ where: { taskId: task, kind: 'COMMENT' } });
      const version = async () => (await h.owner.task.findUniqueOrThrow({ where: { id: task } })).version;

      const at = await Promise.all(Array.from({ length: 5 }, () => post(task, body, randomUUID())));
      expect(at.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      const v = await version();
      await forgetKeys();
      const again = await post(task, body, randomUUID()).expect(200);
      expect(again.body.data).toMatchObject({ id: task, version: v });
      expect(await rows()).toHaveLength(1);

      const thread = async () =>
        (await h.http().get(`${api}/admin/tasks/${task}`).set(admin.headers).expect(200)).body.data.history as {
          kind: string;
          clientId: string | null;
        }[];
      expect((await thread()).filter((x) => x.kind === 'COMMENT').map((x) => x.clientId)).toEqual([clientId]);
      expect((await thread()).filter((x) => x.kind !== 'COMMENT').every((x) => x.clientId === null)).toBe(true);

      // another text or another task with this id: refused; another author may have the same id
      for (const r of [await post(task, { ...body, body: 'Other' }), await post(second)])
        expect([r.status, r.body.error.details?.reason]).toEqual([409, 'CLIENT_ID_USED']);
      const byAdmin = await h.http().post(`${api}/admin/tasks/${task}/comments`).set(admin.headers).send(body);
      expect(byAdmin.status).toBe(200);
      expect(await rows()).toHaveLength(2);

      await h.owner.taskHistory.deleteMany({ where: { taskId: task, kind: 'COMMENT', actorUserId: A.userId } });
      await post(task, body, randomUUID()).expect(200);
      expect((await rows()).map((x) => x.actorUserId)).toEqual([A.adminId]);
      // two comments with the same words and no id are two comments
      for (let i = 0; i < 2; i++) await post(task, { body: 'Done' }).expect(200);
      expect((await rows()).filter((x) => x.comment === 'Done')).toHaveLength(2);
    });

    /** A task of the person, and the same task given to somebody else. */
    const taskFor = async (admin: { headers: Record<string, string> }) => {
      const category = await h.owner.masterValue.findFirstOrThrow({
        where: { tenantId: A.tenantId, list: { key: 'task_category' } },
      });
      const r = await h
        .http()
        .post(`${api}/admin/tasks`)
        .set(admin.headers)
        .send({
          title: 'Secret title',
          categoryCode: category.code,
          dueAt: new Date(Date.now() + 86_400_000).toISOString(),
          assignees: { userIds: [A.userId] },
        });
      return r.body.data.tasks[0].id as string;
    };
    const saved = (id: string, comment: string) => ({
      id,
      alreadySaved: true,
      comment: { id: comment, savedAt: expect.any(String) },
    });

    it('task comment, the task belongs to somebody else by now: saved is said, nothing of the task', async () => {
      const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
      const task = await taskFor(admin);
      const body = { body: 'Front shelf only', clientId: randomUUID() };
      await send('post', `/tasks/${task}/comments`, body, randomUUID()).expect(200);
      const row = await h.owner.taskHistory.findFirstOrThrow({ where: { taskId: task, kind: 'COMMENT' } });
      await h.owner.task.update({ where: { id: task }, data: { assigneeUserId: A.adminId } });
      await forgetKeys();
      const again = await send('post', `/tasks/${task}/comments`, body, randomUUID()).expect(200);
      expect(again.body.data).toEqual(saved(task, row.id));
      // everything else is as if the task did not exist: a new comment, a comment without an id, an unknown task
      for (const b of [{ ...body, clientId: randomUUID() }, { body: body.body }])
        await send('post', `/tasks/${task}/comments`, b).expect(404);
      const other = await send('post', `/tasks/${randomUUID()}/comments`, body);
      expect([other.status, other.body.error.details?.reason]).toEqual([409, 'CLIENT_ID_USED']);
      expect(await h.owner.taskHistory.count({ where: { taskId: task, kind: 'COMMENT' } })).toBe(1);
    });

    it('issue comment: the operationId is remembered for good, also when the issue went to somebody else', async () => {
      const issue = await h.owner.issue.create({
        data: {
          tenantId: A.tenantId,
          title: 'Secret title',
          status: 'OPEN',
          workflowVersion: 1,
          raisedByUserId: A.adminId,
          ownerUserId: A.userId,
        },
      });
      const operationId = randomUUID();
      const body = { body: 'Dealer called back', operationId };
      const post = (b: object = body, id = issue.id) => send('post', `/issues/${id}/comments`, b, randomUUID());
      const now = () => h.owner.issue.findUniqueOrThrow({ where: { id: issue.id } });
      const rows = () => h.owner.issueComment.findMany({ where: { issueId: issue.id, kind: 'COMMENT' } });
      const told = () => h.owner.outboxEvent.count({ where: { tenantId: A.tenantId, eventType: 'issue.commented' } });

      const at = await Promise.all(Array.from({ length: 5 }, () => post()));
      expect(at.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      const [before, events] = [await now(), await told()];
      expect([before.commentCount, (await rows()).length, events]).toEqual([1, 1, 1]);
      await forgetKeys();
      const again = (await post().expect(200)).body.data;
      expect(again.comments.map((c: { clientId: string | null }) => c.clientId)).toEqual([operationId]);
      expect([await now(), await told()]).toEqual([before, events]);

      for (const r of [await post({ ...body, body: 'Other' }), await post(body, randomUUID())])
        expect([r.status, r.body.error.details?.reason, r.body.error.retryable]).toEqual([
          409,
          'CLIENT_ID_USED',
          false,
        ]);

      // an id that is no UUID (the contract allows any text) works the same, but is not shown
      const text = { body: 'Second', operationId: 'comment 2 / ग्राहक' };
      for (let i = 0; i < 2; i++) {
        const r = (await post(text).expect(200)).body.data;
        expect(r.comments.map((c: { clientId: string | null }) => c.clientId)).toEqual([operationId, null]);
        await forgetKeys();
      }
      // no id: two comments
      for (let i = 0; i < 2; i++) await post({ body: 'Same words' }).expect(200);
      expect(await rows()).toHaveLength(4);

      await h.owner.issue.update({ where: { id: issue.id }, data: { ownerUserId: A.adminId } });
      const first = (await rows()).find((r) => r.body === body.body)!;
      expect((await post().expect(200)).body.data).toEqual(saved(issue.id, first.id));
      await post({ body: 'New' }).expect(404);
      expect(await rows()).toHaveLength(4);
    });

    it('what was sent cannot be read or tried out from the table; after a change of the key a repetition is still one', async () => {
      const requests = h.app.get(ClientRequests);
      const prisma = h.app.get(PrismaService);
      const sent = {
        tenantId: A.tenantId,
        userId: A.userId,
        kind: 'TASK_COMMENT' as const,
        clientId: randomUUID(),
        content: [randomUUID(), 'yes'],
      };
      const claim = (r: ClientRequests, o = sent) =>
        prisma.withTenant(A.tenantId, (tx) => r.claim(tx, { ...o, recordId: randomUUID() }));
      expect(await claim(requests)).toBe(true);
      const other = { ...sent, clientId: randomUUID() };
      expect(await claim(requests, other)).toBe(true);
      const rows = await h.owner.clientRequest.findMany({ where: { userId: A.userId, kind: 'TASK_COMMENT' } });
      const hashes = rows.map((r) => r.contentHash.split(':')[1]);
      for (const text of [JSON.stringify(sent.content), JSON.stringify(Object.values(sent))])
        expect(hashes).not.toContain(createHash('sha256').update(text).digest('hex'));
      expect(new Set(hashes).size).toBe(2); // the same words twice do not look the same

      const config = { ...h.app.get<AppConfig>(APP_CONFIG), CLIENT_REQUEST_HASH_SECRET: 'k'.repeat(40) };
      const later = new ClientRequests(config, h.app.get(FilesMaintenanceJob));
      expect(await claim(later)).toBe(false);
      await expect(claim(requests, { ...sent, content: ['x'] })).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('files.maintenance forgets ids after the time of the platform setting; younger ones cannot be deleted at all', async () => {
      const DAY = 86_400_000;
      const add = async (days: number) => {
        const id = randomUUID();
        const row = { id, tenantId: A.tenantId, userId: A.userId, kind: 'TASK_COMMENT', clientId: id, recordId: id };
        await h.owner.clientRequest.create({
          data: { ...row, contentHash: 'x', createdAt: new Date(Date.now() - days * DAY) },
        });
        return id;
      };
      const left = async () =>
        (await h.owner.clientRequest.findMany({ where: { tenantId: A.tenantId } })).map((r) => r.id).sort();
      const clean = () => h.app.get(FilesMaintenanceJob).runTenant(A.tenantId, { only: ['clientRequests'] });
      const [old, year, recent] = [await add(731), await add(400), await add(80)];
      expect(await clean()).toEqual({ clientRequestsDeleted: 1 });
      expect(await left()).toEqual([year, recent].sort());
      expect(old).toBeDefined();
      const key = 'client.requests';
      const stored = await h.owner.platformSetting.findUniqueOrThrow({ where: { key } });
      expect(stored.value).toEqual({ retentionDays: 730 });
      try {
        await h.owner.platformSetting.update({ where: { key }, data: { value: { retentionDays: 365 } } });
        expect(await clean()).toEqual({ clientRequestsDeleted: 1 });
        // a value that is not allowed counts as the default
        await h.owner.platformSetting.update({ where: { key }, data: { value: { retentionDays: 1 } } });
        expect(await clean()).toEqual({ clientRequestsDeleted: 0 });
      } finally {
        await h.owner.platformSetting.update({ where: { key }, data: { value: { retentionDays: 730 } } });
      }
      expect(await h.app.get(PrismaService).withTenant(A.tenantId, (tx) => tx.clientRequest.deleteMany())).toEqual({
        count: 0,
      });
      expect(await left()).toEqual([recent]);
    });

    it('bootstrap says what this server accepts', async () => {
      const r = await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200);
      expect(r.body.data.capabilities).toEqual([
        'CLIENT_IDS',
        'DEVICE_CONSENT_TIME',
        'UNSENT_COUNTS',
        'FOR_USER_ID',
        'LATE_SHIFT_CHECK_IN',
      ]);
    });

    it('only a comment with an id may be sent again without its key', () => {
      const repeatable = (b: object, method: object) =>
        (Reflect.getMetadata(IDEMPOTENT, method) as { repeatable: (x: unknown) => boolean }).repeatable(b);
      const [task, issue] = [h.app.get(TasksController).comment, h.app.get(MobileIssuesController).comment];
      const id = randomUUID();
      expect([
        repeatable({ body: 'x', clientId: id }, task),
        repeatable({ body: 'x' }, task),
        repeatable({ body: 'x', operationId: id }, issue),
        repeatable({ body: 'x' }, issue),
      ]).toEqual([true, false, true, false]);
    });
  });
});
