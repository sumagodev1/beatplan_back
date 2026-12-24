import { createHash, randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';
import { NOTIFICATION_EVENT_TYPES, OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { grantToRole } from '../support/rbac.js';

const api = '/api/v1';
type M = 'get' | 'post' | 'put' | 'patch' | 'delete';
type S = { headers: Record<string, string> };
type Route = {
  m: M;
  path: string;
  /** module that switches the route off (none: core routes — files, notifications, approvals inbox, team live) */
  mod?: 'attendance' | 'gps_tracking' | 'visits' | 'tasks' | 'expenses' | 'notifications' | 'approvals';
  body?: () => object;
  /** list routes answer 200 without the other organization's / out-of-scope records */
  list?: boolean;
};

/** a bulk answer echoes every requested id; only items reported as done count as touched */
function written(data: unknown): unknown {
  if (Array.isArray(data) && data.every((x) => !!x && typeof x === 'object' && 'ok' in x))
    return (data as { ok: boolean }[]).filter((x) => x.ok);
  return data ?? {};
}

/**
 * PHASE9_CONTRACT §10.11 (module 11) / BUILD_GUIDE M.2: every Phase 9 endpoint under attack — another organization's
 * admin (cross-tenant), a manager of another branch (out of scope), the field user on manager actions, an auditor
 * writing, the module switched off, the wrong login channel, a suspended organization, a revoked device, and
 * self-approval of each core entity on its manual decision path. After every attack the victim's records are unchanged.
 */
describeDb('Phase 9 attack suite — field work endpoints', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let adminB: WebSession;
  let other: WebSession; // manager of another branch of A
  let auditor: WebSession;
  let field: Session;
  let fieldB: Session;
  let mgrId = '';
  const id: Record<string, string> = {};
  let routes: Route[] = [];
  let mobile: Route[] = [];
  const shift = (d: string, n: number) =>
    new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

  /**
   * The set-up leaves events behind, and with JOBS_ENABLED=true a dispatcher of this process or another one turns them
   * into notifications of A while a test runs. They are all delivered before the first snapshot.
   */
  const delivered = async () => {
    await h.app.get(OutboxDispatcher).drain(new Date(), { tenantId: A.tenantId });
    await vi.waitFor(
      async () =>
        expect(
          await h.owner.outboxEvent.count({
            where: {
              tenantId: A.tenantId,
              eventType: { in: [...NOTIFICATION_EVENT_TYPES] },
              status: { in: ['PENDING', 'FAILED'] },
              availableAt: { lte: new Date() },
            },
          }),
        ).toBe(0),
      { timeout: 20_000, interval: 100 },
    );
  };
  const snapshot = async () => {
    const t = { tenantId: A.tenantId };
    const sel = { id: true, version: true } as const;
    return JSON.stringify(
      await Promise.all([
        h.owner.attendanceDay.findMany({ where: t, select: { ...sel, checkInAt: true }, orderBy: { id: 'asc' } }),
        h.owner.attendanceCorrection.findMany({ where: t, select: { ...sel, status: true }, orderBy: { id: 'asc' } }),
        h.owner.leaveRequest.findMany({ where: t, select: { ...sel, status: true }, orderBy: { id: 'asc' } }),
        h.owner.leaveBalance.findMany({ where: t, orderBy: { id: 'asc' } }),
        h.owner.task.findMany({ where: t, select: { ...sel, status: true }, orderBy: { id: 'asc' } }),
        h.owner.taskHistory.count({ where: t }),
        h.owner.expenseClaim.findMany({ where: t, select: { ...sel, status: true }, orderBy: { id: 'asc' } }),
        h.owner.visit.findMany({ where: t, select: { ...sel, status: true }, orderBy: { id: 'asc' } }),
        // exports of the caller's own scope are legitimate writes (their content is checked separately)
        h.owner.fileMetadata.findMany({
          where: { ...t, purpose: { not: 'EXPORT' } },
          select: { id: true, status: true },
          orderBy: { id: 'asc' },
        }),
        h.owner.approvalRequest.findMany({ where: t, select: { ...sel, status: true }, orderBy: { id: 'asc' } }),
        h.owner.notification.findMany({ where: t, select: { id: true, readAt: true }, orderBy: { id: 'asc' } }),
        h.owner.expensePolicy.findMany({ where: t, select: sel, orderBy: { id: 'asc' } }),
        h.owner.tenantNotificationTemplate.findMany({ where: t, orderBy: { id: 'asc' } }),
        h.owner.tenantNotificationChannel.findMany({ where: t, orderBy: { channel: 'asc' } }),
        h.owner.carryForwardRecord.findMany({ where: t, select: { id: true, closedAt: true }, orderBy: { id: 'asc' } }),
      ]),
    );
  };

  const call = (r: Route, s: S) => {
    const path = r.path.replace(/:(\w+)/g, (_, k: string) => id[k] ?? randomUUID());
    const q = h
      .http()
      [r.m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return r.body ? q.send(r.body()) : q;
  };
  const send = (m: 'post' | 'put', path: string, body: object, s: S = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9X');
    B = await seedTestTenant(h, 'P9Y');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    fieldB = await login(h, B.code);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    // a second branch with its own manager; an auditor (AUDITOR template, read-only)
    const branch = (
      await send('post', '/admin/hierarchy/nodes', {
        treeKey: 'ORG_REPORTING',
        parentId: A.nodeIds.ORG_REPORTING!.root,
        code: 'MGR-2',
        name: 'Other branch',
        reason: 'attack suite',
      }).expect(200)
    ).body.data.id as string;
    await send('post', '/admin/employees', {
      employeeCode: 'OTH-1',
      name: 'Other Manager',
      mobile: '9822500001',
      roleKeys: ['MANAGER'],
      placement: { nodeId: branch },
      reason: 'attack suite',
    }).expect(200);
    other = await webOtpLogin(h, A.code, '9822500001');
    const role = (
      await send('post', '/admin/roles/from-template', { templateKey: 'AUDITOR', reason: 'audit' }).expect(200)
    ).body.data as { id: string; key: string; version: number; calculatedChannel: string };
    await send('post', `/admin/roles/${role.id}/confirm-channel`, {
      channel: role.calculatedChannel,
      reason: 'ok',
      version: role.version,
    }).expect(200);
    await send('post', '/admin/employees', {
      employeeCode: 'AUD-1',
      name: 'Auditor',
      mobile: '9822500002',
      roleKeys: [role.key],
      placement: { nodeId: A.nodeIds.ORG_REPORTING!.root },
      reason: 'attack suite',
    }).expect(200);
    auditor = await webOtpLogin(h, A.code, '9822500002');

    // ── victim records of A (the field user's work under MGR-1; approval rules active) ──
    const yesterday = shift(A.today, -1);
    id.user = A.userId;
    id.visit = A.visitIds[0]!;
    id.day = randomUUID();
    await h.owner.attendanceDay.create({
      data: {
        id: id.day,
        tenantId: A.tenantId,
        userId: A.userId,
        date: new Date(`${A.today}T00:00:00Z`),
        checkInAt: new Date(Date.now() - 3_600_000),
        source: 'SYNC',
      },
    });
    const corr = (
      await send(
        'post',
        '/mobile/attendance/corrections',
        { date: yesterday, kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' },
        field,
      ).expect(200)
    ).body.data;
    id.correction = corr.id;
    // first working day from today + 9 (weekly offs / holidays carry no leave)
    let leave: { id: string; approvalRequestId: string } | null = null;
    for (let n = 9; !leave && n < 17; n++) {
      const d = shift(A.today, n);
      const r = await send(
        'post',
        '/mobile/leave/requests',
        { typeCode: 'UNPAID', fromDate: d, toDate: d, reason: 'Family' },
        field,
      );
      if (r.status === 200) leave = r.body.data;
    }
    if (!leave) throw new Error('no working day found for the victim leave');
    id.leave = leave.id;
    id.request = leave.approvalRequestId;
    id.task = (
      (
        await send(
          'post',
          '/admin/tasks',
          {
            title: 'Collect dues',
            categoryCode: 'COLLECTION_FOLLOW_UP',
            dueAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
            assignees: { userIds: [A.userId] },
          },
          mgr,
        ).expect(200)
      ).body.data as { tasks: { id: string }[] }
    ).tasks[0]!.id;
    id.claim = (
      await send(
        'post',
        '/mobile/expense-claims',
        {
          title: 'Week',
          periodFrom: yesterday,
          periodTo: A.today,
          items: [{ typeCode: 'MISC', date: yesterday, amount: 300, description: 'Toll' }],
        },
        field,
      ).expect(200)
    ).body.data.id;
    const body = Buffer.from('victim photo');
    id.file = (
      await send(
        'post',
        '/files/presign-upload',
        {
          purpose: 'VISIT_PHOTO',
          mime: 'image/jpeg',
          sizeBytes: body.length,
          sha256: createHash('sha256').update(body).digest('hex'),
        },
        field,
      ).expect(200)
    ).body.data.fileId;
    id.notification =
      (await h.owner.notification.findFirst({ where: { tenantId: A.tenantId, userId: A.userId } }))?.id ?? randomUUID();
    id.policy = (
      await send('post', '/admin/expense-policies', {
        code: 'MISC_CAP',
        name: 'Misc cap',
        typeCode: 'MISC',
        period: 'PER_ITEM',
        capAmount: 1000,
        effectiveFrom: `${A.today.slice(0, 7)}-01`,
      }).expect(200)
    ).body.data.id;

    id.carry = (
      await h.owner.carryForwardRecord.create({
        data: {
          tenantId: A.tenantId,
          decision: 'CARRY_FORWARD',
          fromVisitId: A.visitIds[1],
          customerId: A.customerIds[1],
          originalUserId: A.userId,
          originalDate: new Date(`${A.today}T00:00:00Z`),
          newUserId: A.userId,
          newDate: new Date(`${shift(A.today, 14)}T00:00:00Z`),
          reasonCode: 'ABSENT',
          chainCount: 1,
        },
      })
    ).id;

    const v = { version: 1 };
    const AT = 'attendance' as const;
    const GPS = 'gps_tracking' as const;
    const EX = 'expenses' as const;
    const TK = 'tasks' as const;
    const NT = 'notifications' as const;
    routes = [
      // approvals (module 9 shapes; the request of A's leave)
      { m: 'get', path: '/approvals/inbox', list: true },
      { m: 'get', path: '/approvals/requests/:request' },
      {
        m: 'post',
        path: '/approvals/requests/:request/actions',
        body: () => ({ action: 'APPROVE', version: 1, operationId: randomUUID() }),
      },
      {
        m: 'post',
        path: '/approvals/bulk',
        body: () => ({ action: 'APPROVE', items: [{ id: id.request, version: 1 }] }),
      },
      // files + notifications (core)
      { m: 'get', path: '/files/:file' },
      { m: 'post', path: '/files/:file/presign-download' },
      { m: 'post', path: '/files/:file/complete', body: () => ({ sha256: 'a'.repeat(64) }) },
      { m: 'get', path: '/me/notifications', list: true },
      { m: 'post', path: '/me/notifications/read', body: () => ({ ids: [id.notification] }) },
      // attendance + corrections + leave
      { m: 'get', path: `/admin/attendance/register?from=${A.today}&to=${A.today}`, mod: AT, list: true },
      { m: 'get', path: '/admin/attendance/today', mod: AT, list: true },
      { m: 'get', path: '/admin/attendance/days/:day', mod: AT },
      { m: 'get', path: '/admin/attendance/corrections', mod: AT, list: true },
      {
        m: 'post',
        path: '/admin/attendance/corrections/:correction/decision',
        mod: AT,
        body: () => ({ ...v, decision: 'APPROVE' }),
      },
      { m: 'post', path: '/admin/attendance/corrections/:correction/cancel', mod: AT, body: () => ({ ...v }) },
      { m: 'get', path: '/admin/leave/requests', mod: AT, list: true },
      {
        m: 'post',
        path: '/admin/leave/requests/:leave/decision',
        mod: AT,
        body: () => ({ ...v, decision: 'APPROVE' }),
      },
      { m: 'post', path: '/admin/leave/requests/:leave/cancel', mod: AT, body: () => ({ ...v, comment: 'x' }) },
      { m: 'get', path: `/admin/leave/calendar?from=${A.today}&to=${shift(A.today, 20)}`, mod: AT, list: true },
      { m: 'get', path: '/admin/leave/balances', mod: AT, list: true },
      { m: 'get', path: '/admin/leave/ledger?userId=:user', mod: AT },
      {
        m: 'post',
        path: '/admin/leave/balances/adjust',
        mod: AT,
        body: () => ({
          userId: A.userId,
          typeCode: 'CASUAL',
          year: Number(A.today.slice(0, 4)),
          delta: 5,
          reason: 'x',
        }),
      },
      // tracking
      { m: 'get', path: '/admin/tracking/live', mod: GPS, list: true },
      { m: 'get', path: `/admin/tracking/timeline?userId=:user&date=${A.today}`, mod: GPS },
      { m: 'get', path: `/admin/tracking/distance?userId=:user&from=${A.today}&to=${A.today}`, mod: GPS },
      { m: 'get', path: '/admin/tracking/geofence-events', mod: GPS, list: true },
      { m: 'get', path: '/admin/tracking/alerts', mod: GPS, list: true },
      { m: 'get', path: '/admin/tracking/compliance', mod: GPS, list: true },
      // visits
      { m: 'get', path: '/admin/visits', mod: 'visits', list: true },
      { m: 'get', path: '/admin/visits/:visit', mod: 'visits' },
      // tasks
      { m: 'get', path: '/admin/tasks', mod: TK, list: true },
      { m: 'get', path: '/admin/tasks/:task', mod: TK },
      { m: 'patch', path: '/admin/tasks/:task', mod: TK, body: () => ({ ...v, title: 'hijacked' }) },
      {
        m: 'post',
        path: '/admin/tasks/:task/transitions',
        mod: TK,
        body: () => ({ ...v, action: 'cancel', comment: 'x' }),
      },
      {
        m: 'post',
        path: '/admin/tasks/:task/reassign',
        mod: TK,
        body: () => ({ ...v, userId: A.userId, reason: 'x' }),
      },
      { m: 'post', path: '/admin/tasks/:task/comments', mod: TK, body: () => ({ body: 'x' }) },
      // expenses
      { m: 'get', path: '/admin/expense-claims', mod: EX, list: true },
      { m: 'get', path: '/admin/expense-claims/:claim', mod: EX },
      {
        m: 'post',
        path: '/admin/expense-claims/:claim/transitions',
        mod: EX,
        body: () => ({ ...v, action: 'approve' }),
      },
      { m: 'get', path: '/admin/expense-policies', mod: EX, list: true },
      { m: 'post', path: '/admin/expense-policies/:policy/deactivate', mod: EX, body: () => ({ ...v }) },
      // P9-B8 (requirements audit): exports, notification administration, tracking access audit, visit summary,
      // task create, carry-forward reassign, expense policy writes, leave preview, correction on behalf, my attendance
      {
        m: 'post',
        path: '/admin/attendance/exports',
        mod: AT,
        body: () => ({ from: shift(A.today, -6), to: A.today, format: 'CSV' }),
      },
      {
        m: 'post',
        path: '/admin/expense-exports',
        mod: EX,
        body: () => ({ from: shift(A.today, -30), to: A.today, profile: 'ACCOUNTING', markExported: true }),
      },
      { m: 'get', path: '/admin/expense-exports', mod: EX, list: true },
      { m: 'get', path: '/admin/notifications/templates', mod: NT, list: true },
      {
        m: 'put',
        path: '/admin/notifications/templates/task.assigned/IN_APP/en',
        mod: NT,
        body: () => ({ subject: 'Hijacked', body: 'Hijacked {{title}}' }),
      },
      { m: 'delete', path: '/admin/notifications/templates/task.assigned/IN_APP/en', mod: NT },
      { m: 'patch', path: '/admin/notifications/channels/SMS', mod: NT, body: () => ({ enabled: true }) },
      {
        m: 'post',
        path: '/admin/notifications/test',
        mod: NT,
        body: () => ({ eventCode: 'TASK_ASSIGNED', channel: 'IN_APP' }),
      },
      { m: 'get', path: '/admin/notifications/deliveries', mod: NT, list: true },
      { m: 'get', path: '/admin/tracking/access-audit', mod: GPS, list: true },
      { m: 'get', path: `/admin/visits/summary?date=${A.today}`, mod: 'visits', list: true },
      {
        m: 'post',
        path: '/admin/tasks',
        mod: TK,
        body: () => ({
          title: 'Injected',
          categoryCode: 'SURVEY',
          dueAt: new Date(Date.now() + 86_400_000).toISOString(),
          assignees: { userIds: [A.userId] },
        }),
      },
      {
        m: 'post',
        path: '/admin/carry-forwards/:carry/reassign',
        body: () => ({ userId: A.userId, date: shift(A.today, 15), reason: 'attack' }),
      },
      {
        m: 'post',
        path: '/admin/expense-policies',
        mod: EX,
        body: () => ({
          code: `X${randomUUID().slice(0, 6)}`,
          name: 'x',
          typeCode: 'MISC',
          period: 'PER_ITEM',
          capAmount: 1,
          effectiveFrom: `${A.today.slice(0, 7)}-01`,
        }),
      },
      { m: 'patch', path: '/admin/expense-policies/:policy', mod: EX, body: () => ({ ...v, capAmount: 99999 }) },
      { m: 'post', path: '/admin/expense-policies/:policy/activate', mod: EX, body: () => ({ ...v }) },
      {
        m: 'get',
        path: `/admin/leave/preview?typeCode=CASUAL&fromDate=${shift(A.today, 9)}&toDate=${shift(A.today, 9)}`,
        mod: AT,
      },
      {
        m: 'post',
        path: '/admin/attendance/corrections',
        mod: AT,
        body: () => ({ userId: A.userId, date: shift(A.today, -3), kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' }),
      },
      { m: 'get', path: `/me/attendance?from=${shift(A.today, -6)}&to=${A.today}`, mod: AT, list: true },
      // monitoring (blocks follow modules; the tree itself is core)
      { m: 'get', path: '/admin/team/live?rootUserId=:user' },
    ];
    mobile = [
      { m: 'get', path: '/mobile/attendance/today', mod: AT },
      { m: 'get', path: '/mobile/attendance/corrections', mod: AT },
      { m: 'post', path: '/mobile/attendance/corrections/:correction/cancel', mod: AT, body: () => ({ ...v }) },
      { m: 'get', path: '/mobile/leave', mod: AT },
      { m: 'post', path: '/mobile/leave/requests/:leave/cancel', mod: AT, body: () => ({ ...v }) },
      { m: 'get', path: '/mobile/tracking/config', mod: GPS },
      { m: 'get', path: '/mobile/expense-claims', mod: EX },
      { m: 'get', path: '/mobile/expense-claims/:claim', mod: EX },
      {
        m: 'post',
        path: '/mobile/expense-claims/:claim/transitions',
        mod: EX,
        body: () => ({ ...v, action: 'submit' }),
      },
      { m: 'get', path: '/mobile/team/live' },
    ];
  });
  afterAll(async () => h?.close());

  const victims = () =>
    Object.entries(id)
      .filter(([k]) => k !== 'policy')
      .map(([, x]) => x);

  it('cross-tenant: the other organization admin never reads or changes A records', async () => {
    await delivered();
    const before = await snapshot();
    for (const r of routes) {
      const res = await call(r, adminB);
      const label = `${r.m.toUpperCase()} ${r.path} → ${res.status}`;
      expect(res.status, label).toBeLessThan(500);
      if (r.list) {
        expect(res.status, label).toBe(200);
        const text = JSON.stringify(res.body.data);
        for (const x of victims()) expect(text.includes(x), `${label} leaks ${x}`).toBe(false);
      } else if (r.m === 'get') expect([400, 403, 404], label).toContain(res.status);
      else if (res.status < 300) {
        const text = JSON.stringify(written(res.body.data));
        for (const x of victims()) expect(text.includes(x), `${label} touched ${x}`).toBe(false);
      }
    }
    // B's phone with A's ids
    for (const r of mobile.filter((x) => x.path.includes(':'))) {
      const res = await call(r, fieldB);
      expect([403, 404], `${r.m.toUpperCase()} ${r.path} (B phone) → ${res.status}`).toContain(res.status);
    }
    expect(await snapshot()).toBe(before);
  });

  it('out of scope: a manager of another branch cannot read or change the field user work', async () => {
    await delivered();
    const before = await snapshot();
    const mine = [id.correction, id.leave, id.task, id.claim, id.visit, id.day, id.request, id.file].filter(Boolean);
    for (const r of routes) {
      const res = await call(r, other);
      const label = `${r.m.toUpperCase()} ${r.path} → ${res.status}`;
      expect(res.status, label).toBeLessThan(500);
      if (r.list) {
        if (res.status === 200) {
          const text = JSON.stringify(res.body.data);
          for (const x of mine) expect(text.includes(x!), `${label} leaks ${x}`).toBe(false);
        } else expect(res.status, label).toBe(403);
      } else if (r.m === 'get') expect([403, 404], label).toContain(res.status);
      else if (res.status < 300) {
        const text = JSON.stringify(written(res.body.data));
        for (const x of mine) expect(text.includes(x!), `${label} touched ${x}`).toBe(false);
      }
    }
    // an export by the other branch manager covers only their own (empty) branch
    const otherId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9822500001' } })).id;
    for (const j of await h.owner.exportJob.findMany({ where: { tenantId: A.tenantId, createdBy: otherId } }))
      expect(j.rowCount, `export ${j.kind} by the other manager`).toBe(0);
    expect(await snapshot()).toBe(before);
  });

  it('field user on manager actions, auditor writes: refused and nothing changes', async () => {
    await delivered();
    const before = await snapshot();
    const managerWrites = routes.filter(
      (r) => r.m !== 'get' && !r.path.startsWith('/files') && !r.path.startsWith('/me/'),
    );
    // the phone session never reaches /admin or /approvals manager actions (channel or permission)
    for (const r of managerWrites) {
      const res = await call(r, field);
      expect([403, 404], `${r.m.toUpperCase()} ${r.path} (field) → ${res.status}`).toContain(res.status);
    }
    // the auditor (read-only template) is refused every write
    for (const r of managerWrites.filter((x) => x.path.startsWith('/admin'))) {
      const res = await call(r, auditor);
      expect(res.status, `${r.m.toUpperCase()} ${r.path} (auditor) → ${res.status}`).toBe(403);
    }
    expect(await snapshot()).toBe(before);
  });

  it('channel: the phone session is refused on /admin, the web session on /mobile', async () => {
    for (const r of routes.filter((x) => x.path.startsWith('/admin'))) {
      const res = await call(r, field);
      expect(res.status, `${r.m.toUpperCase()} ${r.path} (phone) → ${res.status}`).toBe(403);
    }
    for (const r of mobile) {
      const res = await call(r, admin);
      expect(res.status, `${r.m.toUpperCase()} ${r.path} (web) → ${res.status}`).toBe(403);
    }
  });

  it('module off: every route of the module answers 403 MODULE_NOT_ENABLED', async () => {
    const mods = ['attendance', 'gps_tracking', 'visits', 'tasks', 'expenses', 'notifications'] as const;
    for (const featureKey of mods) {
      const ent = await h.owner.tenantEntitlementOverride.create({
        data: { tenantId: A.tenantId, featureKey, enabled: false },
      });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      try {
        for (const r of [...routes, ...mobile].filter((x) => x.mod === featureKey)) {
          const s = r.path.startsWith('/mobile') ? field : admin;
          const res = await call(r, s);
          expect(`${r.m.toUpperCase()} ${r.path} → ${res.status} ${res.body?.error?.code}`).toBe(
            `${r.m.toUpperCase()} ${r.path} → 403 MODULE_NOT_ENABLED`,
          );
        }
        // team live drops the module's block instead of failing
        const live = (await get('/admin/team/live', mgr).expect(200)).body.data;
        const p = live.people.find((x: { userId: string }) => x.userId === A.userId);
        const block = { attendance: 'attendance', gps_tracking: 'tracking', visits: 'visits', tasks: 'tasks' }[
          featureKey as string
        ];
        if (p && block) expect(p[block], `${featureKey} block`).toBeNull();
      } finally {
        await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
        await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      }
    }
  });

  it('self-approval: nobody decides their own correction, leave, task or claim', async () => {
    // manual decision paths: no rule routes these (rules off for this organization)
    await h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    // the manager requests for themself on the web (keys of a self-service manager role)
    await grantToRole(h, A.tenantId, 'MANAGER', ['att.correction.request', 'leave.request.create']);
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    const self = (res: { status: number; body: { error?: { details?: { reason?: string } } } }, what: string) => {
      expect(`${what} → ${res.status} ${res.body.error?.details?.reason}`).toBe(
        `${what} → 403 SELF_APPROVAL_FORBIDDEN`,
      );
    };
    const c = (
      await send(
        'post',
        '/admin/attendance/corrections',
        { date: shift(A.today, -2), kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' },
        mgr,
      ).expect(200)
    ).body.data;
    expect(c.approvalRequestId).toBeNull();
    self(
      await send(
        'post',
        `/admin/attendance/corrections/${c.id}/decision`,
        { decision: 'APPROVE', version: c.version },
        mgr,
      ),
      'correction',
    );
    // the first working day from today + 12 (a weekly off / holiday alone is no leave day)
    let l: { id: string; version: number; approvalRequestId: string | null } | null = null;
    for (let n = 12; !l && n < 20; n++) {
      const d = shift(A.today, n);
      const r = await send(
        'post',
        '/admin/leave/requests',
        { typeCode: 'UNPAID', fromDate: d, toDate: d, reason: 'Self' },
        mgr,
      );
      if (r.status === 200) l = r.body.data;
    }
    if (!l) throw new Error('no working day found for the leave request');
    expect(l.approvalRequestId).toBeNull();
    self(
      await send('post', `/admin/leave/requests/${l.id}/decision`, { decision: 'APPROVE', version: l.version }, mgr),
      'leave',
    );
    const t = (
      (
        await send(
          'post',
          '/admin/tasks',
          {
            title: 'Own task',
            categoryCode: 'COLLECTION_FOLLOW_UP',
            dueAt: new Date(Date.now() + 86_400_000).toISOString(),
            assignees: { userIds: [mgrId] },
          },
          mgr,
        ).expect(200)
      ).body.data as { tasks: { id: string }[] }
    ).tasks[0]!;
    const st = await h.owner.task.update({
      where: { id: t.id },
      data: { status: 'SUBMITTED', version: { increment: 1 } },
    });
    self(await send('post', `/admin/tasks/${t.id}/transitions`, { action: 'close', version: st.version }, mgr), 'task');
    const claim = await h.owner.expenseClaim.create({
      data: {
        tenantId: A.tenantId,
        number: `CLM-SELF-${randomUUID().slice(0, 6)}`,
        userId: mgrId,
        periodFrom: new Date(`${A.today}T00:00:00Z`),
        periodTo: new Date(`${A.today}T00:00:00Z`),
        status: 'SUBMITTED',
        currency: 'INR',
        totalAmount: 100,
        submittedAt: new Date(),
      },
    });
    self(
      await send('post', `/admin/expense-claims/${claim.id}/transitions`, { action: 'approve', version: 1 }, mgr),
      'claim',
    );
    // the records stay undecided
    expect((await h.owner.attendanceCorrection.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('PENDING');
    expect((await h.owner.leaveRequest.findUniqueOrThrow({ where: { id: l.id } })).status).toBe('PENDING');
    expect((await h.owner.task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('SUBMITTED');
    expect((await h.owner.expenseClaim.findUniqueOrThrow({ where: { id: claim.id } })).status).toBe('SUBMITTED');
  });

  it('suspended organization and revoked device are refused on the field routes', async () => {
    const C = await seedTestTenant(h, 'P9U');
    const s = await login(h, C.code);
    const paths = ['/mobile/attendance/today', '/mobile/leave', '/mobile/expense-claims', '/mobile/tracking/config'];
    for (const p of paths) expect((await get(p, s)).status, p).toBe(200);
    await h.owner.tenant.update({ where: { id: C.tenantId }, data: { status: 'SUSPENDED' } });
    for (const p of [...paths, '/mobile/sync/pull?dataset=tasks'])
      expect((await get(p, s)).status, `${p} (suspended)`).toBeGreaterThanOrEqual(401);
    await h.owner.tenant.update({ where: { id: C.tenantId }, data: { status: 'ACTIVE' } });
    const ca = await webLogin(h, C.code, C.adminEmail, DEMO_PASSWORD);
    const dev = (await get('/admin/devices?status=ACTIVE&pageSize=10', ca).expect(200)).body.data[0];
    await send('post', `/admin/devices/${dev.id}/revoke`, { reason: 'lost', wipe: false }, ca).expect(200);
    for (const p of [...paths, '/mobile/sync/pull?dataset=expenses'])
      expect((await get(p, s)).status, `${p} (revoked)`).toBeGreaterThanOrEqual(401);
    const batch = await h
      .http()
      .post(`${api}/mobile/tracking/batches`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send({ batchId: randomUUID(), samples: [] });
    expect(batch.status).toBeGreaterThanOrEqual(400);
  });
});
