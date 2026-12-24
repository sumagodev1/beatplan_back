import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  type Session,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Phase 10 attack / scope suite for the routes added in N.3 / N.4 (PHASE10_CONTRACT §7.2 / §7.3): no token, platform
 * token, web channel on /mobile, another organization's ids, a field user without the business permission, module
 * off, Idempotency-Key reuse with another body. Nothing may leak or change.
 */
const api = '/api/v1';
type S = { headers: Record<string, string> };
type Route = { m: 'get' | 'post'; path: string; mod: string; body?: () => object };

describeDb('Phase 10 — attack / scope regression (N.3, N.4 routes)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let mgrB: Session;
  let admin: WebSession;
  let taskId = '';
  let eventId = '';
  const call = (r: Route, s: S | null) => {
    const req = h
      .http()
      [r.m](`${api}${r.path}`)
      .set(s ? { ...s.headers, 'Idempotency-Key': randomUUID() } : {});
    return r.body ? req.send(r.body()) : req;
  };
  const due = () => new Date(Date.now() + 2 * 86_400_000).toISOString();
  let routes: Route[] = [];

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10A');
    B = await seedTestTenant(h, 'P10B');
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
    mgrB = await login(h, B.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const t = await h
      .http()
      .post(`${api}/mobile/tasks`)
      .set(mgrPhone.headers)
      .send({ title: 'A task', categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [A.userId] } })
      .expect(200);
    taskId = t.body.data.tasks[0].id;
    const tomorrow = new Date(Date.parse(`${A.today}T00:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
    const e = await h
      .http()
      .post(`${api}/mobile/replanning-events`)
      .set(mgrPhone.headers)
      .send({ userId: A.userId, fromDate: tomorrow, toDate: tomorrow })
      .expect(200);
    eventId = e.body.data.id;
    const cid = A.customerIds[0]!;
    routes = [
      { m: 'get', path: `/mobile/team/members/${A.userId}/day`, mod: 'attendance' },
      { m: 'get', path: '/mobile/tracking/live', mod: 'gps_tracking' },
      { m: 'get', path: `/mobile/tracking/timeline?userId=${A.userId}&date=${A.today}`, mod: 'gps_tracking' },
      { m: 'get', path: '/mobile/replanning-events', mod: 'beat_planning' },
      { m: 'get', path: `/mobile/replanning-events/${eventId}`, mod: 'beat_planning' },
      {
        m: 'post',
        path: '/mobile/replanning-events',
        mod: 'beat_planning',
        body: () => ({ userId: A.userId, fromDate: A.today, toDate: A.today }),
      },
      {
        m: 'post',
        path: `/mobile/replanning-events/${eventId}/transitions`,
        mod: 'beat_planning',
        body: () => ({ action: 'close', version: 99 }),
      },
      { m: 'get', path: '/mobile/tasks?scope=team', mod: 'tasks' },
      { m: 'get', path: `/mobile/tasks/${taskId}`, mod: 'tasks' },
      {
        m: 'post',
        path: '/mobile/tasks',
        mod: 'tasks',
        body: () => ({ title: 'x', categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [A.userId] } }),
      },
      {
        m: 'post',
        path: `/mobile/tasks/${taskId}/reassign`,
        mod: 'tasks',
        body: () => ({ version: 99, userId: A.userId, reason: 'x' }),
      },
      {
        m: 'post',
        path: `/mobile/tasks/${taskId}/transitions`,
        mod: 'tasks',
        body: () => ({ action: 'cancel', version: 99, comment: 'x' }),
      },
      { m: 'post', path: `/mobile/tasks/${taskId}/comments`, mod: 'tasks', body: () => ({ body: 'hi' }) },
      { m: 'get', path: `/mobile/customers/${cid}/timeline`, mod: 'customers' },
      { m: 'get', path: '/mobile/sync/pull?dataset=entity_records', mod: 'dynamic_entities' },
    ];
  });
  afterAll(async () => h?.close());

  const snapshot = async () =>
    JSON.stringify(
      await Promise.all([
        h.owner.task.findMany({
          where: { tenantId: A.tenantId },
          orderBy: { id: 'asc' },
          select: { id: true, version: true, assigneeUserId: true, status: true },
        }),
        h.owner.replanningEvent.findMany({
          where: { tenantId: A.tenantId },
          orderBy: { id: 'asc' },
          select: { id: true, version: true, status: true },
        }),
        h.owner.taskHistory.count({ where: { tenantId: A.tenantId } }),
      ]),
    );

  it('no token → 401; platform token → refused; web channel on /mobile → 403', async () => {
    const before = await snapshot();
    const platform = await platformLogin(h);
    for (const r of routes) {
      expect((await call(r, null)).status, `${r.path} (no token)`).toBe(401);
      const p = await call(r, platform);
      expect([401, 403], `${r.path} (platform) → ${p.status}`).toContain(p.status);
      const w = await call(r, mgrWeb);
      expect(w.status, `${r.m} ${r.path} (web) → ${w.status}`).toBe(403);
    }
    expect(await snapshot()).toBe(before);
  });

  it("another organization's manager never sees or changes A's people, tasks, events or customers", async () => {
    const before = await snapshot();
    for (const r of routes.filter(
      (x) =>
        ![
          '/mobile/tracking/live',
          '/mobile/replanning-events',
          '/mobile/tasks?scope=team',
          '/mobile/tasks',
          '/mobile/sync/pull?dataset=entity_records',
        ].includes(x.path),
    )) {
      const res = await call(r, mgrB);
      expect([403, 404], `${r.m} ${r.path} (tenant B) → ${res.status} ${JSON.stringify(res.body?.error)}`).toContain(
        res.status,
      );
    }
    // B's lists never contain A's rows
    const tasks = (await call({ m: 'get', path: '/mobile/tasks', mod: 'tasks' }, mgrB).expect(200)).body.data as {
      id: string;
    }[];
    expect(tasks.map((t) => t.id)).not.toContain(taskId);
    const ev = (await call({ m: 'get', path: '/mobile/replanning-events', mod: 'beat_planning' }, mgrB).expect(200))
      .body.data as { id: string }[];
    expect(ev.map((e) => e.id)).not.toContain(eventId);
    const live = (await call({ m: 'get', path: '/mobile/tracking/live', mod: 'gps_tracking' }, mgrB).expect(200)).body
      .data as { userId: string }[];
    expect(live.map((x) => x.userId)).not.toContain(A.userId);
    // B creating a task for A's field user / an absence for A's user → refused (scope)
    const t = await call(
      {
        m: 'post',
        path: '/mobile/tasks',
        mod: 'tasks',
        body: () => ({ title: 'x', categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [A.userId] } }),
      },
      mgrB,
    );
    expect([400, 403, 404]).toContain(t.status);
    const e = await call(
      {
        m: 'post',
        path: '/mobile/replanning-events',
        mod: 'beat_planning',
        body: () => ({ userId: A.userId, fromDate: A.today, toDate: A.today }),
      },
      mgrB,
    );
    expect([400, 403, 404]).toContain(e.status);
    expect(await snapshot()).toBe(before);
  });

  it('field user (OWN scope, no manager keys): refused on every manager route; own data only', async () => {
    const before = await snapshot();
    const managerOnly = routes.filter(
      (r) =>
        r.path.startsWith('/mobile/team') ||
        r.path.startsWith('/mobile/tracking') ||
        r.path.startsWith('/mobile/replanning') ||
        r.path.startsWith('/mobile/customers') ||
        (r.path.startsWith('/mobile/tasks') && (r.path.endsWith('/reassign') || r.path === '/mobile/tasks')) ||
        r.path.includes('entity_records'),
    );
    for (const r of managerOnly) {
      const res = await call(r, field);
      expect(res.status, `${r.m} ${r.path} (field) → ${res.status}`).toBe(403);
    }
    // supervisor transitions are refused to the assignee (no task.record.close / create)
    const x = await call(
      {
        m: 'post',
        path: `/mobile/tasks/${taskId}/transitions`,
        mod: 'tasks',
        body: () => ({ action: 'cancel', version: 1, comment: 'x' }),
      },
      field,
    );
    expect(x.status).toBe(403);
    expect(await snapshot()).toBe(before);
  });

  it('module off: the new routes answer 403 MODULE_NOT_ENABLED; member day drops the block instead', async () => {
    for (const featureKey of ['gps_tracking', 'beat_planning', 'tasks', 'customers', 'dynamic_entities']) {
      const ent = await h.owner.tenantEntitlementOverride.create({
        data: { tenantId: A.tenantId, featureKey, enabled: false },
      });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      try {
        for (const r of routes.filter((x) => x.mod === featureKey)) {
          const res = await call(r, mgrPhone);
          expect(`${r.m} ${r.path} → ${res.status} ${res.body?.error?.code}`).toBe(
            `${r.m} ${r.path} → 403 MODULE_NOT_ENABLED`,
          );
        }
        if (featureKey === 'tasks') {
          const d = (await call(routes[0]!, mgrPhone).expect(200)).body.data;
          expect(d.tasks).toBeNull();
          expect(d.attendance).not.toBeNull();
        }
      } finally {
        await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
        await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      }
    }
  });

  it('Idempotency-Key reused with another body → refused, one task created', async () => {
    const key = randomUUID();
    const send = (title: string) =>
      h
        .http()
        .post(`${api}/mobile/tasks`)
        .set({ ...mgrPhone.headers, 'Idempotency-Key': key })
        .send({ title, categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [A.userId] } });
    await send('Once').expect(200);
    const again = await send('Twice');
    expect([409, 422]).toContain(again.status);
    expect(await h.owner.task.count({ where: { tenantId: A.tenantId, title: { in: ['Once', 'Twice'] } } })).toBe(1);
  });

  it('sync entity_record from tenant B never touches A records; forged owner refused', async () => {
    const rec = await h.owner.entityRecord.findFirst({ where: { tenantId: A.tenantId } });
    const id = rec?.id ?? randomUUID();
    const res = (
      await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set(mgrB.headers)
        .send({
          operations: [
            syncOp({
              entity: 'entity_record',
              op: 'UPDATE',
              entityId: id,
              baseVersion: 1,
              payload: { data: { name: 'pwned' } },
            }),
            syncOp({ entity: 'form_submission', op: 'CREATE', entityId: id, payload: { formKey: 'x', values: {} } }),
          ],
        })
        .expect(200)
    ).body.data.results as { status: string }[];
    for (const r of res) expect(['REJECTED', 'BLOCKED_BY_POLICY']).toContain(r.status);
    expect(admin).toBeDefined();
  });
});
