import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OutboxService } from '../../src/common/outbox/outbox.service.js';
import { MockPushAdapter } from '../../src/notifications/channels.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { pushUid } from '../../src/notifications/push/push-adapters.js';
import { PushReceipts } from '../../src/notifications/push/push-receipts.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Phase 10 step N.6 (PHASE10_CONTRACT §7.5, module B5): push data v1, hint pushes from outbox events, notification
 * open (GET /me/notifications/:id marks read), Expo receipts job step, catalogue links.
 */
const api = '/api/v1';

describeDb('Phase 10 — push transport + notification open (§7.5)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let fieldB: Session;
  let dispatcher: OutboxDispatcher;
  let push: MockPushAdapter;
  let stub: Server;
  const receipts: Record<string, unknown> = {
    'ticket-ok': { status: 'ok' },
    'ticket-gone': { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
  };

  const enqueue = (
    tenantId: string,
    eventType: string,
    payload: Record<string, unknown>,
    aggregateId: string = randomUUID(),
  ) =>
    h.app
      .get(PrismaService)
      .withTenant(tenantId, (tx) =>
        h.app.get(OutboxService).enqueue(tx, { tenantId, aggregateType: 'test', aggregateId, eventType, payload }),
      );
  const token = (s: Session, t: string) =>
    h.http().post(`${api}/me/push-tokens`).set(s.headers).send({ provider: 'MOCK', token: t }).expect(200);
  const hintsTo = (to: string) => push.sent.filter((m) => m.to === to && m.data?.kind === 'hint');

  beforeAll(async () => {
    stub = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        const ids = (JSON.parse(raw || '{}') as { ids?: string[] }).ids ?? [];
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({ data: Object.fromEntries(ids.filter((i) => receipts[i]).map((i) => [i, receipts[i]])) }),
        );
      });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
    h = await createHarness({ EXPO_PUSH_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}` });
    A = await seedTestTenant(h, 'P10N');
    B = await seedTestTenant(h, 'P10O');
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
    fieldB = await login(h, B.code);
    dispatcher = h.app.get(OutboxDispatcher);
    push = h.app.get(MockPushAdapter);
    await token(field, 'mock-p10-field');
    await token(mgrPhone, 'mock-p10-mgr');
    await token(fieldB, 'mock-p10-fieldB');
    await dispatcher.drain();
  });
  afterAll(async () => {
    await h?.close();
    await new Promise<void>((r) => stub.close(() => r()));
  });

  it('notification push carries data v1 { notificationId, eventCode, route, params, uid }', async () => {
    push.reset();
    const taskId = randomUUID();
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.assigned',
      recipients: [A.userId],
      data: { title: 'Collect cheque', dueAt: '2026-12-31', taskId },
    });
    await dispatcher.drain(new Date(Date.now() + 1000));
    const m = push.sent.find((x) => x.to === 'mock-p10-field')!;
    const n = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, templateKey: 'task.assigned' },
      orderBy: { createdAt: 'desc' },
    });
    expect(m.data).toEqual({
      v: 1,
      kind: 'notification',
      notificationId: n.id,
      eventCode: n.eventCode,
      route: 'tasks',
      params: { id: taskId },
      uid: pushUid(A.tenantId, A.userId),
    });
    const d = await h.owner.notificationDelivery.findFirstOrThrow({
      where: { notificationId: n.id, channel: 'PUSH' },
    });
    expect(d).toMatchObject({ status: 'SENT', provider: 'MOCK_PUSH:MOCK', providerRef: `mock-${d.id}` });
  });

  it('GET /me/notifications/:id: own → item + marked read (idempotent, MOBILE + WEB); another person / org → 404', async () => {
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.assigned',
      recipients: [A.userId, A.managerId],
      data: { title: 'Open me', dueAt: '2026-12-31', taskId: randomUUID() },
    });
    await dispatcher.drain(new Date(Date.now() + 1000));
    const mine = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, readAt: null },
      orderBy: { createdAt: 'desc' },
    });
    const before = (await h.http().get(`${api}/me/notifications/count`).set(field.headers).expect(200)).body.data as {
      unread: number;
    };
    const one = (await h.http().get(`${api}/me/notifications/${mine.id}`).set(field.headers).expect(200)).body.data as {
      id: string;
      readAt: string | null;
      link: { route: string } | null;
    };
    expect(one).toMatchObject({ id: mine.id, link: { route: 'tasks' } });
    expect(one.readAt).toEqual(expect.any(String));
    const after = (await h.http().get(`${api}/me/notifications/count`).set(field.headers).expect(200)).body.data as {
      unread: number;
    };
    expect(after.unread).toBe(before.unread - 1);
    const again = (await h.http().get(`${api}/me/notifications/${mine.id}`).set(field.headers).expect(200)).body
      .data as { readAt: string };
    expect(again.readAt).toBe(one.readAt);
    // the manager's own copy opens on the web too; the field user's id is not theirs → 404
    const mgrs = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.managerId, readAt: null },
      orderBy: { createdAt: 'desc' },
    });
    await h.http().get(`${api}/me/notifications/${mgrs.id}`).set(mgrWeb.headers).expect(200);
    await h.http().get(`${api}/me/notifications/${mine.id}`).set(mgrWeb.headers).expect(404);
    await h.http().get(`${api}/me/notifications/${mine.id}`).set(fieldB.headers).expect(404);
    await h.http().get(`${api}/me/notifications/${randomUUID()}`).set(field.headers).expect(404);
    await h.http().get(`${api}/me/notifications/not-a-uuid`).set(field.headers).expect(400);
    await h.http().get(`${api}/me/notifications/${mine.id}`).expect(401);
  });

  it('hint pushes: authz / team / config changes → silent data push (kind hint), no inbox row; stale events not hinted', async () => {
    push.reset();
    const inbox0 = await h.owner.notification.count({ where: { tenantId: A.tenantId } });
    await enqueue(A.tenantId, 'user.roles_changed', { userId: A.userId, roleKeys: ['FIELD_EMPLOYEE'] }, A.userId);
    await enqueue(A.tenantId, 'employee.transferred', { userId: A.userId, effectiveFrom: A.today }, A.userId);
    await enqueue(A.tenantId, 'form.published', { key: 'any' });
    await dispatcher.drain(new Date(Date.now() + 1000));
    const f = hintsTo('mock-p10-field');
    expect(f.map((m) => m.data!.eventCode).sort()).toEqual(['authz.changed', 'config.changed', 'team.changed']);
    expect(f[0]!.data).toMatchObject({
      v: 1,
      notificationId: null,
      route: null,
      params: {},
      uid: pushUid(A.tenantId, A.userId),
    });
    expect(f[0]!.title).toBe('');
    // the reporting manager hears team.changed + the org-wide config.changed; tenant B hears nothing
    expect(
      hintsTo('mock-p10-mgr')
        .map((m) => m.data!.eventCode)
        .sort(),
    ).toEqual(['config.changed', 'team.changed']);
    expect(hintsTo('mock-p10-fieldB')).toHaveLength(0);
    // no inbox rows / deliveries for hints; the events are consumed
    expect(await h.owner.notification.count({ where: { tenantId: A.tenantId } })).toBe(inbox0);
    expect(
      await h.owner.outboxEvent.count({
        where: {
          tenantId: A.tenantId,
          eventType: { in: ['user.roles_changed', 'form.published'] },
          status: { not: 'PUBLISHED' },
        },
      }),
    ).toBe(0);
    // coalesced: the same hint again within 30 s is not re-sent
    await enqueue(A.tenantId, 'user.roles_changed', { userId: A.userId }, A.userId);
    await dispatcher.drain(new Date(Date.now() + 2000));
    expect(hintsTo('mock-p10-field').filter((m) => m.data!.eventCode === 'authz.changed')).toHaveLength(1);
    // a stale backlog event (> 1 h old) is consumed without a hint
    push.reset();
    await enqueue(B.tenantId, 'user.roles_changed', { userId: B.userId }, B.userId);
    await h.owner.outboxEvent.updateMany({
      where: { tenantId: B.tenantId, eventType: 'user.roles_changed', status: 'PENDING' },
      data: { createdAt: new Date(Date.now() - 2 * 3_600_000) },
    });
    await dispatcher.drain(new Date(Date.now() + 1000));
    expect(hintsTo('mock-p10-fieldB')).toHaveLength(0);
    // the organization switched push off → no hints
    await h.owner.tenantNotificationChannel.upsert({
      where: { tenantId_channel: { tenantId: B.tenantId, channel: 'PUSH' } },
      create: { tenantId: B.tenantId, channel: 'PUSH', enabled: false },
      update: { enabled: false },
    });
    await enqueue(B.tenantId, 'form.published', { key: 'x' });
    await dispatcher.drain(new Date(Date.now() + 1000));
    expect(hintsTo('mock-p10-fieldB')).toHaveLength(0);
  });

  it('pushReceipts step: Expo ticket ok → DELIVERED; DeviceNotRegistered → DEAD + token invalidated; not ready → kept', async () => {
    const tok = await h.owner.pushToken.findFirstOrThrow({ where: { tenantId: A.tenantId, userId: A.userId } });
    const n = await h.owner.notification.findFirstOrThrow({ where: { tenantId: A.tenantId, userId: A.userId } });
    const mk = (ref: string) =>
      h.owner.notificationDelivery.create({
        data: {
          tenantId: A.tenantId,
          notificationId: n.id,
          userId: A.userId,
          templateKey: 'task.assigned',
          eventCode: n.eventCode,
          channel: 'PUSH',
          provider: 'EXPO:EXPO',
          targetRef: tok.id,
          status: 'SENT',
          sentAt: new Date(Date.now() - 20 * 60_000),
          providerRef: ref,
        },
      });
    const ok = await mk('ticket-ok');
    const gone = await mk('ticket-gone');
    const later = await mk('ticket-not-ready');
    const fresh = await h.owner.notificationDelivery.update({
      where: { id: (await mk('ticket-ok')).id },
      data: { sentAt: new Date() }, // < 15 min: not read yet
    });
    const r = await h.app
      .get(PrismaService)
      .withTenant(A.tenantId, (tx) => h.app.get(PushReceipts).check(tx, new Date()));
    expect(r).toEqual({ pushReceipts: 2, pushDelivered: 1, pushFailed: 1, pushTokensInvalidated: 1 });
    const get = (id: string) => h.owner.notificationDelivery.findUniqueOrThrow({ where: { id } });
    expect(await get(ok.id)).toMatchObject({ status: 'DELIVERED', receiptCheckedAt: expect.any(Date) as unknown });
    expect(await get(gone.id)).toMatchObject({
      status: 'DEAD',
      lastError: expect.stringContaining('DeviceNotRegistered') as unknown,
    });
    expect(await get(later.id)).toMatchObject({ status: 'SENT', receiptCheckedAt: null });
    expect(await get(fresh.id)).toMatchObject({ status: 'SENT', receiptCheckedAt: null });
    expect((await h.owner.pushToken.findUniqueOrThrow({ where: { id: tok.id } })).invalidatedAt).not.toBeNull();
  });

  it('catalogue: workflow / assignment / target events carry a deep link (code + platform mirror)', async () => {
    const rows = await h.owner.notificationTemplateCatalogue.findMany({
      where: {
        templateKey: { in: ['workflow.notify', 'workflow.sla_breached', 'assignment.new', 'target.shortfall'] },
      },
    });
    expect(Object.fromEntries(rows.map((r) => [r.templateKey, (r.deepLink as { route: string }).route]))).toEqual({
      'workflow.notify': 'record',
      'workflow.sla_breached': 'record',
      'assignment.new': 'plans',
      'target.shortfall': 'targets',
    });
  });
});
