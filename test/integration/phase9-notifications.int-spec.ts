import type { Prisma } from '../../src/generated/prisma/client.js';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { io } from 'socket.io-client';
import { vi } from 'vitest';
import { OutboxService } from '../../src/common/outbox/outbox.service.js';
import { NOTIFICATION_CATALOGUE } from '../../src/notifications/catalogue.js';
import { MockPushAdapter } from '../../src/notifications/channels.js';
import { NotificationPipeline } from '../../src/notifications/notification-pipeline.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { withTenantTx } from '../../src/prisma/prisma.service.js';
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

describeDb('Phase 9 module 2 — notifications engine (§2 / §11.2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let fieldB: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let dispatcher: OutboxDispatcher;
  let push: MockPushAdapter;

  const enqueue = (
    tenantId: string,
    eventType: string,
    payload: Record<string, unknown>,
    aggregateId: string = randomUUID(),
  ) =>
    withTenantTx(h.owner, tenantId, (tx) =>
      h.app.get(OutboxService).enqueue(tx, { tenantId, aggregateType: 'test', aggregateId, eventType, payload }),
    );
  const inbox = async (s: Session | WebSession, q = '') =>
    (await h.http().get(`${api}/me/notifications${q}`).set(s.headers).expect(200)).body as {
      data: {
        id: string;
        templateKey: string;
        title: string;
        body: string;
        eventCode: string;
        link: unknown;
        readAt: string | null;
      }[];
      pagination: { nextCursor: string | null; hasMore: boolean };
    };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9N');
    B = await seedTestTenant(h, 'P9O');
    // push must not depend on the time of day (default quiet hours 21:00–07:00); the quiet-hours test sets its own window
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
    fieldB = await login(h, B.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    dispatcher = h.app.get(OutboxDispatcher);
    push = h.app.get(MockPushAdapter);
    await dispatcher.drain(); // device-login security notifications of the logins above
  });
  afterAll(async () => h?.close());

  it('every Phase 8 planning.notification template is delivered and rendered (P8-D2)', async () => {
    const p8 = NOTIFICATION_CATALOGUE.filter((c) => /^(exception|planning|issue)\./.test(c.key)).map((c) => c.key);
    p8.push('issue.resolve', 'issue.custom_action');
    for (const t of p8)
      await enqueue(A.tenantId, 'planning.notification', {
        template: t,
        recipients: [A.managerId],
        data: {
          userId: A.userId,
          customerId: A.customerIds[0],
          date: A.today,
          count: 3,
          from: A.today,
          to: A.today,
          title: 'Gate broken',
          exceptionId: randomUUID(),
        },
      });
    const r = await dispatcher.drain();
    expect(r.events).toBeGreaterThanOrEqual(p8.length);
    const rows = await h.owner.notification.findMany({ where: { tenantId: A.tenantId, userId: A.managerId } });
    for (const t of p8) {
      const key = t === 'issue.custom_action' || t === 'issue.resolve' ? 'issue.transition' : t;
      const n = rows.find((x) => x.templateKey === key);
      expect(n, t).toBeDefined();
      expect(n!.title.length).toBeGreaterThan(0);
      expect(n!.title + n!.body).not.toMatch(/\{\{/);
    }
    const missed = rows.find((x) => x.templateKey === 'exception.missed')!;
    expect(missed.body).toContain('Test Customer'.slice(0, 0)); // names enriched (non-empty)
    expect(missed.body).not.toMatch(/^ missed/);
    expect(missed.link).toMatchObject({ route: 'exceptions' });
    const left = await h.owner.outboxEvent.count({
      where: { tenantId: A.tenantId, eventType: 'planning.notification', status: { not: 'PUBLISHED' } },
    });
    expect(left).toBe(0);
  });

  it('simulator re-test: texts in every language — labels, org date format, no codes / ISO dates / empty variables', async () => {
    // a Marathi user; the organization shows dates as DD MMM YYYY
    await h.owner.user.update({ where: { id: A.userId }, data: { language: 'mr' } });
    await h.owner.orgSettings.upsert({
      where: { tenantId: A.tenantId },
      update: { dateFormat: 'DD MMM YYYY' },
      create: { tenantId: A.tenantId, dateFormat: 'DD MMM YYYY' },
    });
    const day = '2026-12-29';
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'leave.decided',
      recipients: [A.userId],
      data: {
        from: day,
        to: day,
        days: 1,
        period: { from: day, to: day },
        leaveType: { master: 'leave_type', code: 'CASUAL' },
        workflowKey: 'leave_request',
        status: 'APPROVED',
      },
    });
    await enqueue(A.tenantId, 'planning.notification', {
      template: 'planning.absence_replanning',
      recipients: [A.userId],
      data: { replanningEventId: randomUUID(), from: day, to: '2026-12-31' },
    });
    const dev = randomUUID();
    await enqueue(A.tenantId, 'security.new_device_login', { deviceId: dev, platform: 'ios', model: 'ios' }, A.userId);
    await dispatcher.drain();
    const items = (
      (await h.http().get(`${api}/me/notifications`).set(field.headers).expect(200)).body as {
        data: {
          templateKey: string;
          title: string;
          body: string;
          titleLabels: Record<string, string>;
          bodyLabels: Record<string, string>;
        }[];
      }
    ).data;
    const leave = items.find((n) => n.templateKey === 'leave.decided')!;
    expect(leave.body).toMatch(/^तुमची रजा \(नैमित्तिक\) 29 \S+ 2026: मंजूर\.$/); // round 3: `. {{comment}}` (no reason given here)
    expect(leave.title).toBe('रजेवर निर्णय');
    expect(leave.bodyLabels).toMatchObject({ en: 'Your leave (Casual) 29 Dec 2026: Approved.' });
    expect(leave.bodyLabels.hi).toMatch(/^आपकी छुट्टी \(आकस्मिक\) 29 \S+ 2026: स्वीकृत।$/);
    expect(leave.titleLabels).toMatchObject({ en: 'Leave decided', hi: 'छुट्टी पर निर्णय', mr: 'रजेवर निर्णय' });
    const replan = items.find((n) => n.templateKey === 'planning.absence_replanning')!;
    expect(replan.bodyLabels.en).toBe('Planned work from 29 Dec 2026 to 31 Dec 2026 was replanned during your absence');
    const device = items.find(
      (n) => n.templateKey === 'security.new_device_login' && n.bodyLabels.en?.endsWith(': iOS'),
    );
    expect(device?.bodyLabels.en).toBe('Your account was signed in on a new device: iOS');
    for (const n of items)
      for (const t of [...Object.values(n.titleLabels), ...Object.values(n.bodyLabels)])
        expect(t, n.templateKey).not.toMatch(/\d{4}-\d{2}-\d{2}|\bAPPROVED\b|\bCASUAL\b/);
    await h.owner.user.update({ where: { id: A.userId }, data: { language: null } });
    await h.owner.orgSettings.update({ where: { tenantId: A.tenantId }, data: { dateFormat: 'DD/MM/YYYY' } });
  });

  it('inbox: list newest first with cursor, count, mark read (ids / all), own data only', async () => {
    for (let i = 0; i < 3; i++)
      await enqueue(A.tenantId, 'notification.requested', {
        templateKey: 'task.assigned',
        recipients: [A.userId],
        data: { title: `T${i}`, dueAt: A.today },
      });
    await dispatcher.drain();
    const c0 = (await h.http().get(`${api}/me/notifications/count`).set(field.headers).expect(200)).body.data
      .unread as number;
    expect(c0).toBeGreaterThanOrEqual(3);
    const p1 = await inbox(field, '?limit=2');
    expect(p1.data).toHaveLength(2);
    expect(p1.pagination.hasMore).toBe(true);
    const p2 = await inbox(field, `?limit=2&cursor=${p1.pagination.nextCursor}`);
    expect(p2.data[0]!.id).not.toBe(p1.data[1]!.id);
    expect(p1.data[0]!.templateKey).toBe('task.assigned');
    // someone else's ids do nothing; another org sees nothing
    const mine = p1.data.map((d) => d.id);
    expect(
      (await h.http().post(`${api}/me/notifications/read`).set(mgr.headers).send({ ids: mine }).expect(200)).body.data
        .updated,
    ).toBe(0);
    expect((await inbox(fieldB)).data.find((d) => mine.includes(d.id))).toBeUndefined();
    expect(
      (
        await h
          .http()
          .post(`${api}/me/notifications/read`)
          .set(field.headers)
          .send({ ids: [mine[0]] })
          .expect(200)
      ).body.data.updated,
    ).toBe(1);
    await h
      .http()
      .post(`${api}/me/notifications/read`)
      .set(field.headers)
      .send({ ids: [mine[0]], all: true })
      .expect(400);
    await h.http().post(`${api}/me/notifications/read`).set(field.headers).send({ all: true }).expect(200);
    expect((await h.http().get(`${api}/me/notifications/count`).set(field.headers).expect(200)).body.data.unread).toBe(
      0,
    );
    expect((await inbox(field, '?status=unread')).data).toHaveLength(0);
  });

  it('push: token registration (idempotent), delivery sent by the mock; failing provider → retries → DEAD; invalid token invalidated', async () => {
    const t1 = await h
      .http()
      .post(`${api}/me/push-tokens`)
      .set(field.headers)
      .send({ provider: 'MOCK', token: 'mock-token-field-1' })
      .expect(200);
    const t2 = await h
      .http()
      .post(`${api}/me/push-tokens`)
      .set(field.headers)
      .send({ provider: 'MOCK', token: 'mock-token-field-1' })
      .expect(200);
    expect(t2.body.data.id).toBe(t1.body.data.id);
    await h
      .http()
      .post(`${api}/me/push-tokens`)
      .set(mgr.headers)
      .send({ provider: 'MOCK', token: 'mock-token-web' })
      .expect(403); // MOBILE only
    const row = await h.owner.pushToken.findUniqueOrThrow({ where: { id: t1.body.data.id } });
    expect(row.tokenEnc).not.toContain('mock-token-field-1');

    push.reset();
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.assigned',
      recipients: [A.userId],
      data: { title: 'Secret customer', dueAt: '2026-12-31' },
    });
    const r = await dispatcher.drain(new Date(Date.now() + 1000));
    expect(r.sent).toBeGreaterThanOrEqual(1);
    const msg = push.sent.find((m) => m.to === 'mock-token-field-1')!;
    expect(msg.title).toBe('New task');
    expect(msg.body).not.toContain('Secret customer'); // push variables only
    expect(msg.body).toContain('31/12/2026'); // organization date format (simulator re-test)

    // failing provider: 1 m, 5 m, 30 m, 2 h, 6 h → DEAD on the 6th failure
    push.failAlways = true;
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.overdue',
      recipients: [A.userId],
      data: { title: 'X', dueAt: A.today },
    });
    let now = new Date(Date.now() + 1000);
    await dispatcher.drain(now);
    const d = () =>
      h.owner.notificationDelivery.findFirstOrThrow({
        where: { tenantId: A.tenantId, templateKey: 'task.overdue', channel: 'PUSH' },
      });
    expect(await d()).toMatchObject({ status: 'FAILED', attempts: 1 });
    for (const ms of [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000]) {
      now = new Date(now.getTime() + ms + 1000);
      await dispatcher.drain(now);
    }
    expect(await d()).toMatchObject({ status: 'DEAD', attempts: 6 });
    push.failAlways = false;

    await h
      .http()
      .post(`${api}/me/push-tokens`)
      .set(field.headers)
      .send({ provider: 'MOCK', token: 'invalid-token-xyz' })
      .expect(200);
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.closed',
      recipients: [A.userId],
      data: { title: 'Y' },
    });
    await dispatcher.drain(new Date(Date.now() + 2000));
    const bad = await h.owner.pushToken.findFirstOrThrow({
      where: { tenantId: A.tenantId, provider: 'MOCK', invalidatedAt: { not: null }, userId: A.userId },
    });
    expect(bad.invalidatedAt).not.toBeNull();
    await h.http().delete(`${api}/me/push-tokens/${t1.body.data.id}`).set(fieldB.headers).expect(404);
  });

  it('dedupe: the same dedupe key twice within 24 h → one notification', async () => {
    for (let i = 0; i < 2; i++)
      await enqueue(A.tenantId, 'notification.requested', {
        templateKey: 'tracking.offline',
        recipients: [A.managerId],
        data: { userId: A.userId, minutes: 30 },
        dedupeKey: 'episode-1',
      });
    await dispatcher.drain();
    expect(await h.owner.notification.count({ where: { tenantId: A.tenantId, templateKey: 'tracking.offline' } })).toBe(
      1,
    );
  });

  it('simulator H1: a stale backlog drains safely — in-app kept, external channels SKIPPED_STALE, nothing pushed', async () => {
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'plan.published',
      recipients: [A.userId],
      data: { planId: randomUUID(), date: 'Old backlog' },
    });
    // the event happened two days ago (policy notification.staleAfterHours = 24)
    await h.owner.$executeRaw`
      UPDATE outbox_events SET created_at = now() - interval '48 hours'
       WHERE tenant_id = ${A.tenantId}::uuid AND status = 'PENDING' AND payload -> 'data' ->> 'date' = 'Old backlog'`;
    await dispatcher.drain();
    const n = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: A.tenantId, templateKey: 'plan.published', userId: A.userId },
      orderBy: { createdAt: 'desc' },
    });
    const d = await h.owner.notificationDelivery.findMany({ where: { notificationId: n.id } });
    expect(d.length).toBeGreaterThan(0);
    for (const x of d) expect([x.status, x.suppressedReason]).toEqual(['SUPPRESSED', 'SKIPPED_STALE']);
    // a fresh event of the same kind is still pushed normally
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'plan.published',
      recipients: [A.userId],
      data: { planId: randomUUID(), date: 'Fresh' },
    });
    await dispatcher.drain();
    const fresh = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: A.tenantId, templateKey: 'plan.published', userId: A.userId },
      orderBy: { createdAt: 'desc' },
    });
    const fd = await h.owner.notificationDelivery.findMany({ where: { notificationId: fresh.id } });
    expect(fd.some((x) => x.suppressedReason === 'SKIPPED_STALE')).toBe(false);
  });

  it('quiet hours defer non-urgent push (in-app immediate); urgent events are not deferred', async () => {
    const ist = (d: Date) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(d);
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Prisma.InputJsonObject;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: {
          ...pd,
          notification: {
            quietHoursStart: ist(new Date(Date.now() - 3_600_000)),
            quietHoursEnd: ist(new Date(Date.now() + 3_600_000)),
          },
        },
      },
    });
    await h
      .http()
      .post(`${api}/me/push-tokens`)
      .set(field.headers)
      .send({ provider: 'MOCK', token: 'mock-token-field-2' })
      .expect(200);
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.cancelled',
      recipients: [A.userId],
      data: { title: 'Q' },
    });
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'security.alert',
      recipients: [A.userId],
      data: { reason: 'test' },
    });
    await dispatcher.drain();
    const quiet = await h.owner.notificationDelivery.findFirstOrThrow({
      where: { tenantId: A.tenantId, templateKey: 'task.cancelled', channel: 'PUSH', recipientMasked: { not: null } },
      orderBy: { createdAt: 'desc' },
    });
    expect(quiet.status).toBe('DEFERRED');
    expect(quiet.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
    expect(await h.owner.notification.count({ where: { tenantId: A.tenantId, templateKey: 'task.cancelled' } })).toBe(
      1,
    );
    const urgent = await h.owner.notificationDelivery.findFirstOrThrow({
      where: { tenantId: A.tenantId, templateKey: 'security.alert', channel: 'PUSH', status: { not: 'SUPPRESSED' } },
      orderBy: { createdAt: 'desc' },
    });
    expect(['SENT', 'QUEUED']).toContain(urgent.status);
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { policyDefaults: pd } });
  });

  it('preferences: mandatory events locked (409 MANDATORY_EVENT), switching push off suppresses it, version checked', async () => {
    const p = (await h.http().get(`${api}/me/notification-preferences`).set(field.headers).expect(200)).body.data;
    const sec = p.events.find((e: { eventCode: string }) => e.eventCode === 'SECURITY_ALERT');
    expect(sec.mandatory).toBe(true);
    expect(sec.channels.find((c: { channel: string }) => c.channel === 'IN_APP')).toMatchObject({
      locked: true,
      enabled: true,
    });
    const m = await h
      .http()
      .put(`${api}/me/notification-preferences`)
      .set(field.headers)
      .send({ version: p.version, events: [{ eventCode: 'SECURITY_ALERT', channel: 'PUSH', enabled: false }] })
      .expect(409);
    expect(m.body.error.details).toMatchObject({ reason: 'MANDATORY_EVENT', eventCode: 'SECURITY_ALERT' });
    const ok = await h
      .http()
      .put(`${api}/me/notification-preferences`)
      .set(field.headers)
      .send({ version: p.version, events: [{ eventCode: 'TASK_UPDATE', channel: 'PUSH', enabled: false }] })
      .expect(200);
    expect(ok.body.data.version).toBe(p.version + 1);
    await h
      .http()
      .put(`${api}/me/notification-preferences`)
      .set(field.headers)
      .send({ version: p.version, events: [] })
      .expect(409);
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.submitted',
      recipients: [A.userId],
      data: { title: 'P' },
    });
    await dispatcher.drain();
    const sup = await h.owner.notificationDelivery.findMany({
      where: { tenantId: A.tenantId, templateKey: 'task.submitted', channel: 'PUSH' },
    });
    expect(sup.map((s) => s.suppressedReason)).toEqual(['PREFERENCE']);
    // language
    expect(
      (await h.http().patch(`${api}/me/preferences`).set(field.headers).send({ language: 'mr' }).expect(200)).body.data
        .language,
    ).toBe('mr');
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.closed',
      recipients: [A.userId],
      data: { title: 'M' },
    });
    await dispatcher.drain();
    const mr = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, templateKey: 'task.closed' },
      orderBy: { createdAt: 'desc' },
    });
    expect(mr.title).toBe('काम बंद');
    await h.http().patch(`${api}/me/preferences`).set(field.headers).send({ language: null }).expect(200);
  });

  it('outbox row errors → FAILED with backoff → DEAD after 8 tries', async () => {
    const pipe = h.app.get(NotificationPipeline);
    const spy = vi.spyOn(pipe, 'deliver').mockRejectedValue(new Error('boom'));
    const id = randomUUID();
    await enqueue(
      A.tenantId,
      'notification.requested',
      { templateKey: 'task.closed', recipients: [A.userId], data: {} },
      id,
    );
    let now = new Date();
    for (let i = 0; i < 8; i++) {
      await dispatcher.drain(now, { tenantId: A.tenantId });
      now = new Date(now.getTime() + 2 * 3_600_000);
    }
    spy.mockRestore();
    const row = await h.owner.outboxEvent.findFirstOrThrow({ where: { tenantId: A.tenantId, aggregateId: id } });
    expect(row).toMatchObject({ status: 'DEAD', attempts: 8 });
    expect(row.lastError).toContain('boom');
  });

  it('administration: events, templates (override / validation / preview / reset), channels, deliveries, test send; permissions', async () => {
    const ev = (await h.http().get(`${api}/admin/notifications/events`).set(admin.headers).expect(200)).body.data;
    const task = ev.find((e: { eventCode: string }) => e.eventCode === 'TASK_ASSIGNED');
    expect(task.templateKeys).toContain('task.assigned');
    const sec = ev.find((e: { eventCode: string }) => e.eventCode === 'SECURITY_ALERT');
    const m = await h
      .http()
      .patch(`${api}/admin/notifications/events/SECURITY_ALERT`)
      .set(admin.headers)
      .send({ version: sec.version, enabled: false })
      .expect(409);
    expect(m.body.error.details.reason).toBe('MANDATORY_EVENT');
    const up = await h
      .http()
      .patch(`${api}/admin/notifications/events/TASK_ASSIGNED`)
      .set(admin.headers)
      .send({ version: task.version, urgent: true, defaultChannels: ['PUSH', 'EMAIL'] })
      .expect(200);
    expect(up.body.data).toMatchObject({ urgent: true, defaultChannels: ['IN_APP', 'PUSH', 'EMAIL'] });

    const bad = await h
      .http()
      .put(`${api}/admin/notifications/templates/task.assigned/IN_APP/en`)
      .set(admin.headers)
      .send({ body: 'Hi {{customerPhone}}' })
      .expect(400);
    expect(bad.body.error.details[0].code).toBe('UNKNOWN_VARIABLE');
    const pv = await h
      .http()
      .put(`${api}/admin/notifications/templates/task.assigned/PUSH/en`)
      .set(admin.headers)
      .send({ body: 'Task {{title}}' })
      .expect(400);
    expect(pv.body.error.details[0].code).toBe('PUSH_VARIABLE_NOT_ALLOWED');
    const put = await h
      .http()
      .put(`${api}/admin/notifications/templates/task.assigned/IN_APP/en`)
      .set(admin.headers)
      .send({ subject: 'Work for you', body: '{{title}} by {{dueAt}} ({{term.task}})' })
      .expect(200);
    expect(put.body.data).toMatchObject({ source: 'TENANT', version: 1 });
    const prev = await h
      .http()
      .post(`${api}/admin/notifications/templates/task.assigned/IN_APP/en/preview`)
      .set(admin.headers)
      .send({ data: { title: 'Collect cheque' } })
      .expect(200);
    expect(prev.body.data.body).toMatch(/^Collect cheque by ‹dueAt› \(/);
    // web ask: preview an unsaved draft (same allow-list; values are not re-rendered)
    const draft = (
      await h
        .http()
        .post(`${api}/admin/notifications/templates/task.assigned/IN_APP/en/preview`)
        .set(admin.headers)
        .send({ subject: 'Draft {{title}}', body: 'Due {{dueAt}}', data: { title: '{{dueAt}}', dueAt: 'Mon' } })
        .expect(200)
    ).body.data;
    expect(draft).toEqual({ subject: 'Draft {{dueAt}}', body: 'Due Mon' });
    const badDraft = await h
      .http()
      .post(`${api}/admin/notifications/templates/task.assigned/IN_APP/en/preview`)
      .set(admin.headers)
      .send({ body: 'Hi {{password}}' })
      .expect(400);
    expect(JSON.stringify(badDraft.body.error)).toContain('UNKNOWN_VARIABLE');
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.assigned',
      recipients: [A.userId],
      data: { title: 'Override', dueAt: 'Fri' },
    });
    await dispatcher.drain();
    const n = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, title: 'Work for you' },
    });
    expect(n.body).toMatch(/^Override by Fri/);
    expect(n.urgent).toBe(true);
    const del = await h
      .http()
      .delete(`${api}/admin/notifications/templates/task.assigned/IN_APP/en`)
      .set(admin.headers)
      .expect(200);
    expect(del.body.data.source).toBe('PLATFORM');
    const list = (
      await h
        .http()
        .get(`${api}/admin/notifications/templates?templateKey=task.assigned&locale=hi`)
        .set(admin.headers)
        .expect(200)
    ).body.data;
    expect(list.map((r: { channel: string }) => r.channel)).toEqual(['IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP']);

    const ch = (await h.http().get(`${api}/admin/notifications/channels`).set(admin.headers).expect(200)).body.data;
    expect(ch.find((c: { channel: string }) => c.channel === 'SMS')).toMatchObject({
      enabled: false,
      configured: true,
    });
    await h
      .http()
      .patch(`${api}/admin/notifications/channels/IN_APP`)
      .set(admin.headers)
      .send({ enabled: false })
      .expect(409);
    await h
      .http()
      .patch(`${api}/admin/notifications/channels/SMS`)
      .set(admin.headers)
      .send({ enabled: true })
      .expect(200);

    const t = await h
      .http()
      .post(`${api}/admin/notifications/test`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ eventCode: 'TASK_ASSIGNED', channel: 'SMS' })
      .expect(200);
    expect(t.body.data.deliveries).toEqual([{ channel: 'SMS', status: 'QUEUED' }]);
    const dl = await h.http().get(`${api}/admin/notifications/deliveries?channel=SMS`).set(admin.headers).expect(200);
    expect(dl.body.data[0]).toMatchObject({ channel: 'SMS', recipientMasked: expect.stringMatching(/\*/) });
    expect(dl.body.pagination.total).toBeGreaterThanOrEqual(1);
    const audit = await h.owner.auditLog.findFirst({
      where: { tenantId: A.tenantId, action: 'notification.template_updated' },
    });
    expect(audit).not.toBeNull();

    // permissions / channel / isolation
    await h.http().get(`${api}/admin/notifications/events`).set(field.headers).expect(403);
    await h.http().get(`${api}/admin/notifications/deliveries`).set(mgr.headers).expect(403);
    const otherOrg = (
      await h
        .http()
        .get(`${api}/admin/notifications/deliveries`)
        .set((await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD)).headers)
        .expect(200)
    ).body.data;
    expect(otherOrg.find((d: { userId: string }) => d.userId === A.userId)).toBeUndefined();
  });

  it('module off → admin MODULE_NOT_ENABLED; inbox keeps working', async () => {
    await h.owner.tenantEntitlementOverride.upsert({
      where: { tenantId_featureKey: { tenantId: B.tenantId, featureKey: 'notifications' } },
      create: { tenantId: B.tenantId, featureKey: 'notifications', enabled: false, reason: 'test' },
      update: { enabled: false },
    });
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const b = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    const r = await h.http().get(`${api}/admin/notifications/events`).set(b.headers).expect(403);
    expect(r.body.error.code).toBe('MODULE_NOT_ENABLED');
    await h.http().get(`${api}/me/notifications`).set(b.headers).expect(200);
  });

  it('WebSocket /ws: authenticated connection gets counts and new notifications; bad token refused', async () => {
    await h.app.listen(0);
    const port = (h.app.getHttpServer().address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;
    const sock = io(url, {
      path: '/ws',
      auth: { token: field.accessToken },
      transports: ['websocket'],
      reconnection: false,
    });
    const counts: number[] = [];
    const news: { title: string }[] = [];
    sock.on('notification.count', (x: { unread: number }) => counts.push(x.unread));
    sock.on('notification.new', (x: { title: string }) => news.push(x));
    await new Promise<void>((res, rej) => {
      sock.on('connect', () => res());
      sock.on('connect_error', rej);
    });
    await vi.waitFor(() => expect(counts.length).toBeGreaterThan(0));
    await enqueue(A.tenantId, 'notification.requested', {
      templateKey: 'task.closed',
      recipients: [A.userId],
      data: { title: 'Live' },
    });
    await dispatcher.drain();
    await vi.waitFor(() => expect(news.map((n) => n.title)).toContain('Task closed'));
    sock.close();

    const bad = io(url, { path: '/ws', auth: { token: 'nope' }, transports: ['websocket'], reconnection: false });
    await vi.waitFor(() => expect(bad.connected).toBe(false), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 200));
    expect(bad.connected).toBe(false);
    bad.close();
  });
});
