import { randomUUID } from 'node:crypto';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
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
type Alloc = { id: string; nodeId: string | null; userId: string | null; value: number; remaining: number | null };
type Target = {
  id: string;
  version: number;
  value: number;
  allocated: number;
  remaining: number | null;
  status: string;
  allocations: Alloc[];
  achievement: { target: number | null; actual: number | null; gap: number | null; achievementPct: number | null };
};

describeDb('Phase 8 module 3 — targets, cascade allocations, publish, achievement, KPI (§4)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let adminB: WebSession;
  let field: Session;
  let nodes: Record<string, string>;
  let adminId = '';
  let t: Target;

  const send = (m: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session = admin) => h.http().get(`${api}${path}`).set(s.headers);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8T');
    B = await seedTestTenant(h, 'P8U');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    const ns = await h.owner.hierarchyNode.findMany({ where: { tenantId: A.tenantId, treeKey: 'ORG_REPORTING' } });
    nodes = Object.fromEntries(ns.map((n) => [n.code, n.id]));
    adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } })).id;
  });
  afterAll(async () => h.close());

  it('create: root node by default, master type, percent ≤ 100, one per node / type / period', async () => {
    await send('post', '/admin/targets', { periodKind: 'MONTH', typeCode: 'NOPE', value: 1 }).expect(400);
    const pct = await send('post', '/admin/targets', { periodKind: 'MONTH', typeCode: 'COVERAGE', value: 120 }).expect(
      400,
    );
    expect(pct.body.error.details[0]).toMatchObject({ path: 'value', code: 'OUT_OF_RANGE' });
    t = (await send('post', '/admin/targets', { periodKind: 'MONTH', typeCode: 'VISIT', value: 100 }).expect(200)).body
      .data;
    expect(t).toMatchObject({
      nodeId: nodes['HQ'],
      typeCode: 'VISIT',
      value: 100,
      allocated: 0,
      remaining: 100,
      status: 'DRAFT',
      type: { unit: 'COUNT', aggregation: 'SUM', kpiKey: 'completed_visits' },
      periodKind: 'MONTH',
    });
    const dup = await send('post', '/admin/targets', { periodKind: 'MONTH', typeCode: 'VISIT', value: 5 }).expect(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { existingId: t.id } });
    // the manager allocates but does not set targets (target.record.edit is a head-office key by default)
    await send(
      'post',
      '/admin/targets',
      { periodKind: 'MONTH', typeCode: 'SALES', value: 5, nodeId: nodes['MGR-1'] },
      mgr,
    ).expect(403);
    // an organization admin of B cannot target A's node
    await send(
      'post',
      '/admin/targets',
      { periodKind: 'MONTH', typeCode: 'SALES', value: 5, nodeId: nodes['MGR-1'] },
      adminB,
    ).expect(404);
  });

  it('cascade: children ≤ parent (EXCEEDS_PARENT), direct children / placed people only, manager splits its share', async () => {
    const over = await send('put', `/admin/targets/${t.id}/allocations`, {
      version: t.version,
      allocations: [
        { nodeId: nodes['MGR-1'], value: 90 },
        { userId: adminId, value: 20 },
      ],
    }).expect(409);
    expect(over.body.error).toMatchObject({
      code: 'EXCEEDS_PARENT',
      details: { parentValue: 100, allocated: 110, remaining: -10 },
    });
    const bad = await send('put', `/admin/targets/${t.id}/allocations`, {
      version: t.version,
      allocations: [
        { nodeId: nodes['TEAM-1'], value: 10 },
        { userId: A.userId, value: 10 },
      ],
    }).expect(400);
    expect(bad.body.error.details.map((d: { path: string; code: string }) => `${d.path}:${d.code}`)).toEqual([
      'allocations.0.nodeId:NOT_CHILD',
      'allocations.1.userId:NOT_PLACED',
    ]);
    t = (
      await send('put', `/admin/targets/${t.id}/allocations`, {
        version: t.version,
        allocations: [
          { nodeId: nodes['MGR-1'], value: 80 },
          { userId: adminId, value: 5 },
        ],
        reason: 'March split',
      }).expect(200)
    ).body.data;
    expect(t).toMatchObject({ allocated: 85, remaining: 15 });
    const mgrAlloc = t.allocations.find((a) => a.nodeId === nodes['MGR-1'])!;
    expect(mgrAlloc).toMatchObject({ value: 80, remaining: 80 });

    // the manager sees the target (its node got a share) but not the HQ person's share; splits its own share
    const seen = (await get(`/admin/targets/${t.id}`, mgr).expect(200)).body.data as Target;
    expect(seen.allocations.map((a) => a.nodeId)).toEqual([nodes['MGR-1']]);
    // UI review H2 (§11.9): anchored on the manager's own share — never the HQ value; the editor's children listed
    const anchored = seen as unknown as {
      viewerScope: string;
      value: number;
      myShare: { nodeId: string; value: number; remaining: number } | null;
      allocatable: { kind: string; nodeId: string | null; userId: string | null }[];
    };
    expect(anchored).toMatchObject({ viewerScope: 'SHARE', value: 80, myShare: { nodeId: nodes['MGR-1'], value: 80 } });
    expect(anchored.allocatable.length).toBeGreaterThan(0);
    const listed = (await get(`/admin/targets?periodKind=MONTH`, mgr).expect(200)).body.data as {
      id: string;
      value: number;
      viewerScope: string;
    }[];
    expect(listed.find((x) => x.id === t.id)).toMatchObject({ value: 80, viewerScope: 'SHARE' });
    // the admin (organization scope) still sees the whole target
    expect((await get(`/admin/targets/${t.id}`).expect(200)).body.data).toMatchObject({
      viewerScope: 'TARGET',
      value: 100,
      myShare: null,
    });
    await send('put', `/admin/targets/${t.id}/allocations`, { version: seen.version, allocations: [] }, mgr).expect(
      404,
    );
    let m = (
      await send(
        'put',
        `/admin/targets/${t.id}/allocations`,
        {
          version: seen.version,
          parentAllocationId: mgrAlloc.id,
          allocations: [{ nodeId: nodes['TEAM-1'], value: 60 }],
        },
        mgr,
      ).expect(200)
    ).body.data as Target;
    const team = m.allocations.find((a) => a.nodeId === nodes['TEAM-1'])!;
    m = (
      await send(
        'put',
        `/admin/targets/${t.id}/allocations`,
        { version: m.version, parentAllocationId: team.id, allocations: [{ userId: A.userId, value: 60 }] },
        mgr,
      ).expect(200)
    ).body.data;
    const person = m.allocations.find((a) => a.userId === A.userId)!;
    await send(
      'put',
      `/admin/targets/${t.id}/allocations`,
      { version: m.version, parentAllocationId: person.id, allocations: [] },
      mgr,
    ).expect(400);
    // a child cannot drop below what it already allocated; a child with allocations cannot be removed
    t = (await get(`/admin/targets/${t.id}`).expect(200)).body.data;
    const below = await send('put', `/admin/targets/${t.id}/allocations`, {
      version: t.version,
      allocations: [
        { nodeId: nodes['MGR-1'], value: 50 },
        { userId: adminId, value: 5 },
      ],
    }).expect(400);
    expect(below.body.error.details[0]).toMatchObject({ path: 'allocations.0.value', code: 'BELOW_ALLOCATED' });
    const rm = await send('put', `/admin/targets/${t.id}/allocations`, {
      version: t.version,
      allocations: [{ userId: adminId, value: 5 }],
    }).expect(409);
    expect(rm.body.error.details.reason).toBe('HAS_ALLOCATIONS');
    // the target itself cannot drop below what is allocated
    const low = await send('patch', `/admin/targets/${t.id}`, { version: t.version, value: 70, reason: 'cut' }).expect(
      409,
    );
    expect(low.body.error).toMatchObject({ code: 'EXCEEDS_PARENT', details: { reason: 'BELOW_ALLOCATED' } });
    t = (await send('patch', `/admin/targets/${t.id}`, { version: t.version, value: 120, reason: 'raise' }).expect(200))
      .body.data;
    expect(t.remaining).toBe(35);
    // B never sees A's target
    await get(`/admin/targets/${t.id}`, adminB).expect(404);
    expect((await get('/admin/targets', adminB).expect(200)).body.data).toEqual([]);
  });

  it('publish → field user sees the target on the phone with actual / gap / %; history; achievement; KPI job', async () => {
    const before = (await get('/mobile/targets/me?periodKind=MONTH', field).expect(200)).body.data;
    expect(before.items).toEqual([]); // drafts are not shown
    t = (
      await send('post', `/admin/targets/${t.id}/transitions`, { action: 'publish', version: t.version }).expect(200)
    ).body.data;
    expect(t.status).toBe('PUBLISHED');
    await send('post', `/admin/targets/${t.id}/transitions`, { action: 'publish', version: t.version }).expect(409);
    // two completed visits of the field user this month
    const visits = await h.owner.visit.findMany({ where: { tenantId: A.tenantId, userId: A.userId }, take: 2 });
    for (const v of visits)
      await h.owner.visit.update({
        where: { id: v.id },
        // Phase 11 (§2.9): Productive % reads `visits.productive`, which the app sets with the outcome
        data: { status: 'COMPLETED', completedAt: new Date(), outcome: 'ORDER', productive: true },
      });
    // Phase 11 (B4b): actuals come from the facts; a new organization has a year of marks, which the job calculates
    await h.app.get(InsightsFactsJob).runTenant(A.tenantId, { hhmm: '10:00', only: ['marks'] });
    const mine = (await get('/mobile/targets/me?periodKind=MONTH', field).expect(200)).body.data;
    expect(mine.items).toEqual([
      expect.objectContaining({ typeCode: 'VISIT', target: 60, actual: 2, gap: 58, achievementPct: 3.33 }),
    ]);
    expect((await get('/mobile/targets/me?periodKind=WEEK', field).expect(200)).body.data.items).toEqual([]);
    // web: achievement of the team node and of the person, with KPIs
    const ach = (await get(`/admin/targets/achievement?nodeId=${nodes['TEAM-1']}`, mgr).expect(200)).body.data;
    expect(ach.items[0]).toMatchObject({ typeCode: 'VISIT', target: 60, actual: 2 });
    const kp = Object.fromEntries(ach.kpis.map((k: { code: string; value: number | null }) => [k.code, k.value]));
    expect(kp).toMatchObject({ completed_visits: 2, productive_visit_pct: 100, order_count: 2, attendance_pct: null });
    await get(`/admin/targets/achievement?userId=${B.userId}`, mgr).expect(404);
    await get(`/admin/targets/achievement?nodeId=${nodes['HQ']}`, mgr).expect(404);
    const hist = (await get(`/admin/targets/${t.id}/history`).expect(200)).body.data;
    expect(hist.map((x: { action: string }) => x.action)).toEqual(
      expect.arrayContaining(['CREATED', 'ALLOCATED', 'VALUE_CHANGED', 'PUBLISHED']),
    );
    const job = h.app.get(PlanningMaintenanceJob);
    const r = await job.runTenant(A.tenantId);
    expect(r.kpiSubjects).toBeGreaterThanOrEqual(4);
    const snap = await h.owner.kpiSnapshot.findFirst({
      where: {
        tenantId: A.tenantId,
        periodId: (t as unknown as { periodId: string }).periodId,
        subjectKind: 'USER',
        subjectId: A.userId,
        kpiCode: 'completed_visits',
      },
    });
    expect(Number(snap!.targetValue)).toBe(60);
    expect(Number(snap!.actualValue)).toBe(2);
    const kpis = (await get('/admin/kpi-definitions').expect(200)).body.data;
    expect(kpis.length).toBeGreaterThanOrEqual(20);
    // history is append-only for the API role
    await expect(
      h.app
        .get((await import('../../src/prisma/prisma.service.js')).PrismaService)
        .withTenant(A.tenantId, (tx) => tx.$executeRaw`UPDATE target_history SET reason = 'x'`),
    ).rejects.toThrow();
  });

  it('authorization: channel, permission, module off', async () => {
    await get('/admin/targets', field).expect(403);
    await h.http().get(`${api}/mobile/targets/me`).set(admin.headers).expect(403);
    const ent = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'targets', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    try {
      expect((await get('/admin/targets').expect(403)).body.error.code).toBe('MODULE_NOT_ENABLED');
      await get('/mobile/targets/me', field).expect(403);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    }
  });
});
