import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OutboxService } from '../../src/common/outbox/outbox.service.js';
import { MockPushAdapter } from '../../src/notifications/channels.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { pushUid } from '../../src/notifications/push/push-adapters.js';
import { PushHints } from '../../src/notifications/push/push-hints.js';
import { PushReceipts } from '../../src/notifications/push/push-receipts.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { NotificationPipeline } from '../../src/notifications/notification-pipeline.js';
import { vi } from 'vitest';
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
  // review H2: the outbox worker marks hints; the hint worker sends them on its own timer
  const pump = async (at: Date) => {
    await dispatcher.drain(at);
    await h.app.get(PushHints).run(at);
  };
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
    // push must not depend on the time of day (default quiet hours 21:00–07:00 hold non-urgent push back)
    for (const t of [A, B]) {
      const row = await h.owner.tenant.findUniqueOrThrow({ where: { id: t.tenantId } });
      const pd = (row.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
      await h.owner.tenant.update({
        where: { id: t.tenantId },
        data: {
          policyDefaults: {
            ...pd,
            notification: { ...(pd.notification ?? {}), quietHoursStart: '00:00', quietHoursEnd: '00:00' },
          } as never,
        },
      });
    }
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

  it('review H1: a slow provider is called outside any transaction; the leased delivery is never sent twice', async () => {
    push.reset();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const orig = push.send.bind(push);
    const spy = vi.spyOn(push, 'send').mockImplementation(async (m) => {
      calls++;
      await gate;
      return orig(m);
    });
    try {
      await enqueue(A.tenantId, 'notification.requested', {
        templateKey: 'task.assigned',
        recipients: [A.userId],
        data: { title: 'Slow provider', dueAt: '2026-12-31', taskId: randomUUID() },
      });
      const at = new Date(Date.now() + 1000);
      const first = dispatcher.drain(at, { tenantId: A.tenantId });
      while (calls === 0) await new Promise((r) => setTimeout(r, 20));
      const d = await h.owner.notificationDelivery.findFirstOrThrow({
        where: { tenantId: A.tenantId, userId: A.userId, channel: 'PUSH', templateKey: 'task.assigned' },
        orderBy: { createdAt: 'desc' },
      });
      // no transaction holds the row while the provider answers; the row is leased (not due) meanwhile
      await h.owner.$transaction(
        (tx) => tx.$queryRaw`SELECT id FROM notification_deliveries WHERE id = ${d.id}::uuid FOR UPDATE NOWAIT`,
      );
      expect(d.status).toBe('QUEUED');
      expect(d.nextAttemptAt!.getTime()).toBeGreaterThan(at.getTime() + 9 * 60_000);
      // another worker pass at the same time finds nothing to send
      await dispatcher.drain(at, { tenantId: A.tenantId });
      expect(calls).toBe(1);
      release();
      expect((await first).sent).toBe(1);
      expect(await h.owner.notificationDelivery.findUniqueOrThrow({ where: { id: d.id } })).toMatchObject({
        status: 'SENT',
        attempts: 1,
      });
      await dispatcher.drain(new Date(at.getTime() + 11 * 60_000), { tenantId: A.tenantId });
      expect(calls).toBe(1);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('review H1: one organization failing never stops the others', async () => {
    push.reset();
    const pipeline = h.app.get(NotificationPipeline);
    const orig = pipeline.claimDue.bind(pipeline);
    const spy = vi
      .spyOn(pipeline, 'claimDue')
      .mockImplementation((tx, tenantId, ...rest) =>
        tenantId === B.tenantId ? Promise.reject(new Error('organization B broken')) : orig(tx, tenantId, ...rest),
      );
    try {
      for (const [t, u] of [
        [B.tenantId, B.userId],
        [A.tenantId, A.userId],
      ] as const)
        await enqueue(t, 'notification.requested', {
          templateKey: 'task.assigned',
          recipients: [u],
          data: { title: 'Isolation', dueAt: '2026-12-31', taskId: randomUUID() },
        });
      await dispatcher.drain(new Date(Date.now() + 1000));
      expect(push.sent.filter((m) => m.to === 'mock-p10-field' && m.templateKey === 'task.assigned')).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    await dispatcher.drain(new Date(Date.now() + 1000));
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
    await pump(new Date(Date.now() + 1000));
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
    // coalesced: changes within 30 s are not sent at once, but ONE trailing hint follows at the end of the window
    // (review M4: the last change is never lost)
    const authz = () => hintsTo('mock-p10-field').filter((m) => m.data!.eventCode === 'authz.changed');
    await enqueue(A.tenantId, 'user.roles_changed', { userId: A.userId }, A.userId);
    await enqueue(A.tenantId, 'user.roles_changed', { userId: A.userId }, A.userId);
    await pump(new Date(Date.now() + 2000));
    expect(authz()).toHaveLength(1);
    await pump(new Date(Date.now() + 20_000));
    expect(authz()).toHaveLength(1);
    await pump(new Date(Date.now() + 32_000));
    expect(authz()).toHaveLength(2);
    await pump(new Date(Date.now() + 70_000));
    expect(authz()).toHaveLength(2);
    // review L5: a transfer also hints the managers it names (before and after)
    const t = await h.app.get(PrismaService).withTenant(A.tenantId, (tx) =>
      h.app.get(PushHints).targets(
        tx,
        {
          eventType: 'employee.transferred',
          aggregateId: A.userId,
          payload: { userId: A.userId, managerUserIds: [B.userId] },
        },
        [],
      ),
    );
    expect(t!.userIds).toEqual(expect.arrayContaining([A.userId, B.userId]));
    // a stale backlog event (> 1 h old) is consumed without a hint
    push.reset();
    await enqueue(B.tenantId, 'user.roles_changed', { userId: B.userId }, B.userId);
    await h.owner.outboxEvent.updateMany({
      where: { tenantId: B.tenantId, eventType: 'user.roles_changed', status: 'PENDING' },
      data: { createdAt: new Date(Date.now() - 2 * 3_600_000) },
    });
    await pump(new Date(Date.now() + 1000));
    expect(hintsTo('mock-p10-fieldB')).toHaveLength(0);
    // the organization switched push off → no hints
    await h.owner.tenantNotificationChannel.upsert({
      where: { tenantId_channel: { tenantId: B.tenantId, channel: 'PUSH' } },
      create: { tenantId: B.tenantId, channel: 'PUSH', enabled: false },
      update: { enabled: false },
    });
    await enqueue(B.tenantId, 'form.published', { key: 'x' });
    await pump(new Date(Date.now() + 1000));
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
      .get(PushReceipts)
      .check((fn) => h.app.get(PrismaService).withTenant(A.tenantId, fn), new Date());
    expect(r).toEqual({ pushReceipts: 2, pushDelivered: 1, pushFailed: 1, pushTokensInvalidated: 1 });
    const get = (id: string) => h.owner.notificationDelivery.findUniqueOrThrow({ where: { id } });
    expect(await get(ok.id)).toMatchObject({ status: 'DELIVERED', receiptCheckedAt: expect.any(Date) as unknown });
    expect(await get(gone.id)).toMatchObject({
      status: 'DEAD',
      lastError: expect.stringContaining('DeviceNotRegistered') as unknown,
    });
    // review M8: a receipt not ready is retried later, behind rows never read
    expect(await get(later.id)).toMatchObject({
      status: 'SENT',
      receiptCheckedAt: null,
      receiptAttemptAt: expect.any(Date),
    });
    expect(await get(fresh.id)).toMatchObject({ status: 'SENT', receiptCheckedAt: null });
    expect((await h.owner.pushToken.findUniqueOrThrow({ where: { id: tok.id } })).invalidatedAt).not.toBeNull();
  });

  it('security audit L2: the upgrade masks push tokens in errors stored before (other organizations, idempotent)', async () => {
    const n = await h.owner.notification.findFirstOrThrow({ where: { tenantId: A.tenantId, userId: A.userId } });
    const row = await h.owner.notificationDelivery.create({
      data: {
        tenantId: A.tenantId,
        notificationId: n.id,
        userId: A.userId,
        templateKey: 'task.assigned',
        eventCode: n.eventCode,
        channel: 'PUSH',
        provider: 'EXPO:EXPO',
        status: 'DEAD',
        lastError:
          'expo: DeviceNotRegistered "ExponentPushToken[abc-123]" is not a registered push notification recipient',
      },
    });
    const sql = readFileSync('prisma/migrations/20270205400000_phase10_push_delivery/migration.sql', 'utf8');
    const block = /DO \$\$[\s\S]*?END \$\$;/.exec(sql)![0];
    for (const run of [1, 2]) {
      await h.owner.$executeRawUnsafe(block);
      const e = (await h.owner.notificationDelivery.findUniqueOrThrow({ where: { id: row.id } })).lastError!;
      expect(e, `run ${run}`).toBe(
        'expo: DeviceNotRegistered "ExponentPushToken[…]" is not a registered push notification recipient',
      );
    }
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
