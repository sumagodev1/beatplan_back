import { randomUUID } from 'node:crypto';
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

const api = '/api/v1';
type M = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Route = {
  m: M;
  path: string;
  /** module that switches the route off */
  mod: 'beat_planning' | 'targets';
  body?: () => object;
  /** list routes answer 200 without the other organization's / out-of-scope records */
  list?: boolean;
  /** a read of an organization-wide object (a planning week) whose rows are scoped to the caller */
  scoped?: boolean;
};

/**
 * PHASE8_CONTRACT §10 module 8 / BUILD_GUIDE M.2: every Phase 8 endpoint under attack — another organization's admin
 * (cross-tenant), a manager of another branch (out of scope), the organization without the module (module off) and the
 * wrong login channel (web on /mobile, phone on /admin). Denied = 403 / 404 (or 400 / 409 for a write whose body names
 * records the caller cannot see); after every attack the victim's records are unchanged (same versions).
 */
/** a bulk answer echoes every requested id; only items reported as done count as touched */
function written(data: unknown): unknown {
  if (Array.isArray(data) && data.every((x) => !!x && typeof x === 'object' && 'ok' in x))
    return (data as { ok: boolean; error?: { code?: string } | null }[]).filter((x) => {
      if (!x.ok) expect(['NOT_FOUND', 'FORBIDDEN']).toContain(x.error?.code);
      return x.ok;
    });
  return data ?? {};
}

describeDb('Phase 8 attack suite — cross-tenant, out-of-scope, module off, channel on every new endpoint', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let adminB: WebSession;
  let other: WebSession; // manager of another branch of A
  let field: Session;
  const id: Record<string, string> = {};
  let routes: Route[] = [];
  const snapshot = async () =>
    JSON.stringify(
      await Promise.all([
        h.owner.plan.findMany({ where: { tenantId: A.tenantId }, select: { id: true, version: true, status: true } }),
        h.owner.target.findMany({ where: { tenantId: A.tenantId }, select: { id: true, version: true } }),
        h.owner.exceptionEvent.findMany({ where: { tenantId: A.tenantId }, select: { id: true, version: true } }),
        h.owner.issue.findMany({ where: { tenantId: A.tenantId }, select: { id: true, version: true } }),
        h.owner.replanningEvent.findMany({ where: { tenantId: A.tenantId }, select: { id: true, version: true } }),
        h.owner.weekClosure.count({ where: { tenantId: A.tenantId } }),
      ]),
    );

  const call = (r: Route, s: { headers: Record<string, string> }) => {
    const path = r.path.replace(/:(\w+)/g, (_, k: string) => id[k] ?? randomUUID());
    const q = h
      .http()
      [r.m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return r.body ? q.send(r.body()) : q;
  };
  const send = (m: 'post' | 'put', path: string, body: object, s: { headers: Record<string, string> } = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8X');
    B = await seedTestTenant(h, 'P8Y');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    await h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    // a second branch under the head office with its own manager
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

    // victim records of A (the field user's work under MGR-1)
    const plan = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: A.today,
          ownerUserId: A.userId,
          items: [{ itemType: 'VISIT', customerId: A.customerIds[0], date: A.today }],
        },
        mgr,
      ).expect(200)
    ).body.data;
    id.plan = plan.id;
    id.item = plan.items[0].id;
    const target = (
      await send('post', '/admin/targets', {
        periodKind: 'MONTH',
        typeCode: 'VISIT',
        value: 10,
        nodeId: A.nodeIds.ORG_REPORTING!.team,
      }).expect(200)
    ).body.data;
    id.target = target.id;
    const day = await h.owner.$queryRaw<{ d: string }[]>`SELECT (${A.today}::date + 1)::text AS d`;
    const ev = (
      await send(
        'post',
        '/admin/replanning-events',
        { userId: A.userId, fromDate: A.today, toDate: day[0]!.d, reason: 'attack suite' },
        mgr,
      ).expect(200)
    ).body.data;
    id.event = ev.id;
    id.exception = ev.affected[0].id;
    id.issue = (
      await send('post', '/mobile/issues', { title: 'Shop asks for credit' }, field).expect(200)
    ).body.data.id;
    id.template = (
      await send(
        'post',
        '/admin/plan-templates',
        { name: 'Week A', ownerUserId: A.userId, fromPlanId: plan.id },
        mgr,
      ).expect(200)
    ).body.data.id;
    id.recurrence = (
      await send(
        'post',
        '/admin/plan-recurrences',
        { ownerUserId: A.userId, customerId: A.customerIds[1], pattern: 'WEEKLY', weekday: 5, startDate: A.today },
        mgr,
      ).expect(200)
    ).body.data.id;
    id.period = plan.periodId;
    // an approved plan with a real pending change request (the change-request routes get real ids + bodies)
    const nextWeek = await h.owner.$queryRaw<{ d: string }[]>`SELECT (${A.today}::date + 7)::text AS d`;
    let ap = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: nextWeek[0]!.d,
          ownerUserId: A.userId,
          items: [{ itemType: 'VISIT', customerId: A.customerIds[0], date: nextWeek[0]!.d }],
        },
        mgr,
      ).expect(200)
    ).body.data;
    ap = (
      await send('post', `/admin/plans/${ap.id}/transitions`, { action: 'submit', version: ap.version }, mgr).expect(
        200,
      )
    ).body.data;
    ap = (
      await send('post', `/admin/plans/${ap.id}/transitions`, { action: 'approve', version: ap.version }).expect(200)
    ).body.data;
    id.approved = ap.id;
    id.approvedItem = ap.items[0].id;
    id.cr = (
      await send(
        'post',
        `/admin/plans/${ap.id}/change-requests`,
        { version: ap.version, reason: 'attack suite', remove: [ap.items[0].id] },
        mgr,
      ).expect(200)
    ).body.data.id;

    const P = 'beat_planning' as const;
    const TG = 'targets' as const;
    const v = { version: 1 };
    routes = [
      // periods + plans (module 1)
      { m: 'get', path: '/admin/planning/periods', mod: P, list: true },
      { m: 'post', path: '/admin/planning/periods/generate', mod: P, body: () => ({}) },
      { m: 'get', path: '/admin/plans', mod: P, list: true },
      {
        m: 'post',
        path: '/admin/plans',
        mod: P,
        body: () => ({ kind: 'WEEK', date: A.today, ownerUserId: A.userId, items: [] }),
      },
      { m: 'get', path: '/admin/plans/:plan', mod: P },
      { m: 'patch', path: '/admin/plans/:plan', mod: P, body: () => ({ ...v, title: 'x' }) },
      {
        m: 'post',
        path: '/admin/plans/:plan/items',
        mod: P,
        body: () => ({ ...v, items: [{ itemType: 'VISIT', customerId: A.customerIds[2], date: A.today }] }),
      },
      {
        m: 'patch',
        path: '/admin/plans/:plan/items',
        mod: P,
        body: () => ({ ...v, items: [{ id: id.item, sequence: 2 }] }),
      },
      { m: 'post', path: '/admin/plans/:plan/items/remove', mod: P, body: () => ({ ...v, itemIds: [id.item] }) },
      {
        m: 'put',
        path: '/admin/plans/:plan/sequence',
        mod: P,
        body: () => ({ ...v, date: A.today, itemIds: [id.item] }),
      },
      { m: 'post', path: '/admin/plans/:plan/transitions', mod: P, body: () => ({ ...v, action: 'submit' }) },
      { m: 'get', path: '/admin/plans/:plan/versions', mod: P },
      { m: 'get', path: '/admin/plans/:plan/versions/1', mod: P },
      {
        m: 'post',
        path: '/admin/plans/:approved/change-requests',
        mod: P,
        body: () => ({ version: 3, reason: 'x', remove: [id.approvedItem] }),
      },
      { m: 'get', path: '/admin/plan-change-requests', mod: P, list: true },
      {
        m: 'post',
        path: '/admin/plan-change-requests/:cr/decision',
        mod: P,
        body: () => ({ ...v, decision: 'APPROVE' }),
      },
      { m: 'post', path: '/admin/plan-change-requests/:cr/cancel', mod: P, body: () => ({ ...v }) },
      // builder (module 2)
      { m: 'post', path: '/admin/plans/:plan/generate', mod: P, body: () => ({ ...v }) },
      { m: 'get', path: '/admin/plans/:plan/impact', mod: P },
      { m: 'get', path: '/admin/plans/:plan/candidates', mod: P },
      { m: 'post', path: '/admin/plans/:plan/copy', mod: P, body: () => ({ ...v, sourcePlanId: id.approved }) },
      { m: 'post', path: '/admin/plans/:plan/apply-template', mod: P, body: () => ({ ...v, templateId: id.template }) },
      {
        m: 'post',
        path: '/admin/planning/daily/generate',
        mod: P,
        body: () => ({ date: A.today, ownerUserIds: [A.userId] }),
      },
      {
        m: 'post',
        path: '/admin/planning/daily/publish',
        mod: P,
        body: () => ({ date: A.today, ownerUserIds: [A.userId] }),
      },
      { m: 'get', path: '/admin/plan-templates', mod: P, list: true },
      { m: 'post', path: '/admin/plan-templates', mod: P, body: () => ({ name: 'x', fromPlanId: id.plan }) },
      { m: 'patch', path: '/admin/plan-templates/:template', mod: P, body: () => ({ ...v, name: 'y' }) },
      { m: 'delete', path: '/admin/plan-templates/:template', mod: P },
      { m: 'get', path: '/admin/plan-recurrences', mod: P, list: true },
      {
        m: 'post',
        path: '/admin/plan-recurrences',
        mod: P,
        body: () => ({
          ownerUserId: A.userId,
          customerId: A.customerIds[3],
          pattern: 'WEEKLY',
          weekday: 2,
          startDate: A.today,
        }),
      },
      { m: 'patch', path: '/admin/plan-recurrences/:recurrence', mod: P, body: () => ({ ...v, weekday: 3 }) },
      { m: 'delete', path: '/admin/plan-recurrences/:recurrence', mod: P },
      // targets (module 3)
      { m: 'get', path: '/admin/targets', mod: TG, list: true },
      { m: 'get', path: '/admin/targets/achievement', mod: TG, list: true },
      { m: 'get', path: '/admin/kpi-definitions', mod: TG, list: true },
      {
        m: 'post',
        path: '/admin/targets',
        mod: TG,
        body: () => ({ periodKind: 'MONTH', typeCode: 'SALES', value: 1, nodeId: A.nodeIds.ORG_REPORTING!.team }),
      },
      { m: 'get', path: '/admin/targets/:target', mod: TG },
      { m: 'patch', path: '/admin/targets/:target', mod: TG, body: () => ({ ...v, value: 99 }) },
      {
        m: 'put',
        path: '/admin/targets/:target/allocations',
        mod: TG,
        body: () => ({ ...v, allocations: [{ userId: A.userId, value: 1 }] }),
      },
      { m: 'post', path: '/admin/targets/:target/transitions', mod: TG, body: () => ({ ...v, action: 'publish' }) },
      { m: 'get', path: '/admin/targets/:target/history', mod: TG },
      // exceptions (module 4)
      { m: 'get', path: '/admin/exceptions', mod: P, list: true },
      { m: 'get', path: '/admin/carry-forwards', mod: P, list: true },
      { m: 'get', path: '/admin/exceptions/:exception', mod: P },
      {
        m: 'post',
        path: '/admin/exceptions/:exception/actions',
        mod: P,
        body: () => ({ ...v, action: 'CLOSE', reason: 'x' }),
      },
      {
        m: 'post',
        path: '/admin/exceptions/bulk-actions',
        mod: P,
        body: () => ({ items: [{ id: id.exception, version: 1 }], action: 'CLOSE', reason: 'x' }),
      },
      // replanning + issues (module 5)
      { m: 'get', path: '/admin/replanning-events', mod: P, list: true },
      {
        m: 'post',
        path: '/admin/replanning-events',
        mod: P,
        body: () => ({ userId: A.userId, fromDate: A.today, toDate: A.today }),
      },
      { m: 'get', path: '/admin/replanning-events/:event', mod: P },
      {
        m: 'post',
        path: '/admin/replanning-events/:event/transitions',
        mod: P,
        body: () => ({ ...v, action: 'cancel' }),
      },
      { m: 'get', path: '/admin/issues', mod: P, list: true },
      { m: 'post', path: '/admin/issues', mod: P, body: () => ({ title: 'x', toUserId: A.userId }) },
      { m: 'get', path: '/admin/issues/:issue', mod: P },
      { m: 'post', path: '/admin/issues/:issue/comments', mod: P, body: () => ({ body: 'x' }) },
      { m: 'post', path: '/admin/issues/:issue/transitions', mod: P, body: () => ({ ...v, action: 'start' }) },
      { m: 'post', path: '/admin/issues/:issue/escalate', mod: P, body: () => ({ ...v }) },
      // week closure (module 6)
      { m: 'post', path: '/admin/planning/weeks/close', mod: P, body: () => ({ periodId: id.period }) },
      { m: 'get', path: '/admin/planning/week-closures', mod: P, list: true },
      { m: 'get', path: '/admin/planning/weeks/summary?periodId=:period', mod: P, scoped: true },
    ];
  });
  afterAll(async () => h.close());

  const mobile: Route[] = [
    { m: 'get', path: '/mobile/plans', mod: 'beat_planning' },
    {
      m: 'post',
      path: '/mobile/plans/:approved/change-requests',
      mod: 'beat_planning',
      body: () => ({ version: 3, reason: 'x', remove: [id.approvedItem] }),
    },
    { m: 'get', path: '/mobile/plans/week-summary', mod: 'beat_planning' },
    { m: 'get', path: '/mobile/targets/me', mod: 'targets' },
    { m: 'get', path: '/mobile/exceptions', mod: 'beat_planning' },
    { m: 'get', path: '/mobile/exceptions/:exception', mod: 'beat_planning' },
    {
      m: 'post',
      path: '/mobile/exceptions/:exception/actions',
      mod: 'beat_planning',
      body: () => ({ version: 1, action: 'CLOSE', reason: 'x' }),
    },
    { m: 'get', path: '/mobile/issues', mod: 'beat_planning' },
    { m: 'post', path: '/mobile/issues', mod: 'beat_planning', body: () => ({ title: 'x' }) },
    { m: 'get', path: '/mobile/issues/:issue', mod: 'beat_planning' },
    { m: 'post', path: '/mobile/issues/:issue/comments', mod: 'beat_planning', body: () => ({ body: 'x' }) },
    {
      m: 'post',
      path: '/mobile/issues/:issue/transitions',
      mod: 'beat_planning',
      body: () => ({ version: 1, action: 'close' }),
    },
  ];

  it('cross-tenant: the other organization admin never reads or changes A records', async () => {
    const before = await snapshot();
    const victims = Object.values(id);
    for (const r of routes) {
      const res = await call(r, adminB);
      const label = `${r.m.toUpperCase()} ${r.path} → ${res.status}`;
      expect(res.status, label).toBeLessThan(500);
      if (r.list) {
        expect(res.status, label).toBe(200);
        const text = JSON.stringify(res.body.data);
        for (const v of victims) expect(text.includes(v), `${label} leaks ${v}`).toBe(false);
      } else if (r.m === 'get') expect([403, 404], label).toContain(res.status);
      else if (res.status < 300) {
        // a write that succeeded may only touch B's own records
        const text = JSON.stringify(written(res.body.data));
        for (const v of victims) expect(text.includes(v), `${label} touched ${v}`).toBe(false);
      }
    }
    expect(await snapshot()).toBe(before);
  });

  it('out of scope: a manager of another branch cannot read or change the field user work', async () => {
    const before = await snapshot();
    const victims = [id.plan, id.exception, id.event, id.template, id.recurrence, A.userId].filter(
      (x): x is string => !!x,
    );
    for (const r of routes.filter((x) => x.mod === 'beat_planning')) {
      const res = await call(r, other);
      const label = `${r.m.toUpperCase()} ${r.path} → ${res.status}`;
      expect(res.status, label).toBeLessThan(500);
      if (r.list || r.scoped) {
        if (res.status === 200) {
          const text = JSON.stringify(res.body.data);
          for (const v of victims) expect(text.includes(v), `${label} leaks ${v}`).toBe(false);
        } else expect(res.status, label).toBe(403);
      } else if (r.m === 'get' && r.path.includes(':')) expect([403, 404], label).toContain(res.status);
      else if (res.status < 300) {
        const text = JSON.stringify(written(res.body.data));
        for (const v of victims) expect(text.includes(v), `${label} touched ${v}`).toBe(false);
      }
    }
    expect(await snapshot()).toBe(before);
  });

  it('channel: the phone session is refused on /admin, the web session on /mobile', async () => {
    for (const r of routes) {
      const res = await call(r, field);
      expect(res.status, `${r.m.toUpperCase()} ${r.path} (phone) → ${res.status}`).toBe(403);
    }
    for (const r of mobile) {
      const res = await call(r, admin);
      expect(res.status, `${r.m.toUpperCase()} ${r.path} (web) → ${res.status}`).toBe(403);
    }
  });

  it('module off: every route answers 403 MODULE_NOT_ENABLED (beat_planning / targets)', async () => {
    for (const featureKey of ['beat_planning', 'targets'] as const) {
      const ent = await h.owner.tenantEntitlementOverride.create({
        data: { tenantId: A.tenantId, featureKey, enabled: false },
      });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      try {
        // Phase 11 B3a: the KPI definitions have a second way in (kpi.definition.manage, module reports), so the admin
        // still reads them; phase11-kpi-definitions checks both ways
        const own = (x: Route) => x.mod === featureKey && x.path !== '/admin/kpi-definitions';
        for (const r of [...routes, ...mobile].filter(own)) {
          const s = r.path.startsWith('/mobile') ? field : admin;
          const res = await call(r, s);
          expect(`${r.m.toUpperCase()} ${r.path} → ${res.status} ${res.body?.error?.code}`).toBe(
            `${r.m.toUpperCase()} ${r.path} → 403 MODULE_NOT_ENABLED`,
          );
        }
        const pull = await h.http().get(`${api}/mobile/sync/pull`).query({ dataset: 'plans' }).set(field.headers);
        if (featureKey === 'beat_planning') expect(pull.body.error?.code).toBe('MODULE_NOT_ENABLED');
      } finally {
        await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
        await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      }
    }
  });
});
