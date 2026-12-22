import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Person = {
  userId: string;
  depth: number;
  managerUserId: string | null;
  attendance: { state: string; checkInAt: string | null } | null;
  tracking: { status: string } | null;
  visits: { planned: number; done: number; missed: number; inProgress: number } | null;
  tasks: { overdue: number } | null;
  exceptions: { open: number } | null;
  flags: string[];
};
type Tree = { root: { id: string }; people: Person[]; total: number; page: number; pageSize: number };

/**
 * PHASE9_CONTRACT §10.1: team live tree (web + phone), bootstrap `team`, boundaries `depth` / `nodeIds`; scope,
 * channel, isolation, module-off blocks, permission gating per block, tracking read audited.
 */
describeDb('Phase 9 module 10 — monitoring + mobile plumbing (§10.1)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let mgrId = '';
  const get = (path: string, s: WebSession | Session) => h.http().get(`/api/v1${path}`).set(s.headers);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9M');
    B = await seedTestTenant(h, 'P9N');
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    // the field user checks in (attendance block)
    const [r] = (
      await h
        .http()
        .post('/api/v1/mobile/sync/push')
        .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
        .send({
          operations: [
            syncOp({
              entity: 'attendance',
              op: 'CREATE',
              payload: { date: A.today, checkInLat: 19.9976, checkInLng: 73.7899 },
              clientTime: new Date().toISOString(),
            }),
          ],
        })
        .expect(200)
    ).body.data.results as { status: string }[];
    expect(r!.status).toBe('ACCEPTED');
  });
  afterAll(async () => h?.close());

  it('web tree: the manager sees the field user with every block; audited; paging; root out of scope → 404', async () => {
    const t = (await get('/admin/team/live', mgr).expect(200)).body.data as Tree;
    expect(t.root.id).toBe(mgrId);
    const p = t.people.find((x) => x.userId === A.userId)!;
    expect(p).toMatchObject({ depth: 1, managerUserId: mgrId });
    expect(p.attendance).not.toBeNull();
    expect(p.tracking).not.toBeNull();
    expect(p.visits).toMatchObject({ planned: expect.any(Number) as number });
    expect(p.tasks).toMatchObject({ overdue: 0 });
    expect(t.total).toBeGreaterThanOrEqual(1);
    expect(
      await h.owner.locationAccessAudit.count({
        where: { tenantId: A.tenantId, actorUserId: mgrId, kind: 'LIVE_VIEW' },
      }),
    ).toBeGreaterThan(0);
    const paged = (await get('/admin/team/live?page=2&pageSize=1', mgr).expect(200)).body.data as Tree;
    expect(paged).toMatchObject({ page: 2, pageSize: 1 });
    // the field user as root (in the manager's scope) has nobody below
    const leaf = (await get(`/admin/team/live?rootUserId=${A.userId}`, mgr).expect(200)).body.data as Tree;
    expect(leaf.people).toEqual([]);
    // someone of another organization / unknown → 404
    await get(`/admin/team/live?rootUserId=${B.userId}`, mgr).expect(404);
    await get('/admin/team/live?depth=7', mgr).expect(400);
  });

  it('blocks follow the permission + module: tracking module off → tracking null, attendance stays', async () => {
    await h.owner.tenantEntitlementOverride.upsert({
      where: { tenantId_featureKey: { tenantId: A.tenantId, featureKey: 'gps_tracking' } },
      create: { tenantId: A.tenantId, featureKey: 'gps_tracking', enabled: false, reason: 'test' },
      update: { enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const m = await webLogin(h, A.code, '9876543211');
    const t = (await get('/admin/team/live', m).expect(200)).body.data as Tree;
    const p = t.people.find((x) => x.userId === A.userId)!;
    expect(p.tracking).toBeNull();
    expect(p.attendance).toMatchObject({ state: 'CHECKED_IN' });
    await h.owner.tenantEntitlementOverride.delete({
      where: { tenantId_featureKey: { tenantId: A.tenantId, featureKey: 'gps_tracking' } },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
  });

  it('phone: /mobile/team/live (MOBILE channel); web route refuses the phone; field user without keys → 403', async () => {
    const t = (await get('/mobile/team/live', mgrPhone).expect(200)).body.data as Tree;
    expect(t.people.map((p) => p.userId)).toContain(A.userId);
    await get('/admin/team/live', mgrPhone).expect(403);
    await get('/mobile/team/live', field).expect(403);
    // other organization's admin never sees A's people
    const b = (await get('/admin/team/live', adminB).expect(200)).body.data as Tree;
    expect(b.people.map((p) => p.userId)).not.toContain(A.userId);
  });

  it('bootstrap team block: manager leads, field user does not', async () => {
    const m = (await get('/mobile/bootstrap', mgrPhone).expect(200)).body.data as { team?: Record<string, unknown> };
    expect(m.team).toMatchObject({ hasTeam: true, directCount: expect.any(Number) as number });
    expect((m.team!.directCount as number) >= 1).toBe(true);
    const f = (await get('/mobile/bootstrap', field).expect(200)).body.data as { team?: Record<string, unknown> };
    expect(f.team).toEqual({ hasTeam: false, directCount: 0, subtreeCount: 0 });
    // offline workflows: task + expense claim next to visit (modules on)
    const wf = (f as unknown as { workflows: Record<string, { states: { code: string }[] }> }).workflows;
    expect(Object.keys(wf).sort()).toEqual(['expense_claim', 'task', 'visit']);
    expect(wf.task!.states.map((x) => x.code)).toContain('SUBMITTED');
  });

  it('boundaries: depth below a root, node list, validation', async () => {
    const terr = A.nodeIds.TERRITORY!;
    const all = (await get('/admin/territories/boundaries', admin).expect(200)).body.data as {
      nodeCode: string;
      nodeId: string;
    }[];
    expect(all.map((b) => b.nodeCode)).toEqual(['MH', 'NSK']);
    const top = (await get(`/admin/territories/boundaries?rootNodeId=${terr.root}&depth=1`, admin).expect(200)).body
      .data as { nodeCode: string; geometry: unknown }[];
    expect(top.map((b) => b.nodeCode)).toEqual(['MH']);
    expect(top[0]!.geometry).not.toBeNull();
    const tops = (await get('/admin/territories/boundaries?depth=1', admin).expect(200)).body.data as {
      nodeCode: string;
    }[];
    expect(tops.map((b) => b.nodeCode)).toEqual(['MH']);
    const one = (await get(`/admin/territories/boundaries?nodeIds=${terr.city}`, admin).expect(200)).body.data as {
      nodeCode: string;
      geometry: unknown;
    }[];
    expect(one.map((b) => b.nodeCode)).toEqual(['NSK']);
    expect(one[0]!.geometry).not.toBeNull();
    await get('/admin/territories/boundaries?nodeIds=not-a-uuid', admin).expect(400);
    // another organization's node ids find nothing
    expect((await get(`/admin/territories/boundaries?nodeIds=${terr.city}`, adminB).expect(200)).body.data).toEqual([]);
  });
});
