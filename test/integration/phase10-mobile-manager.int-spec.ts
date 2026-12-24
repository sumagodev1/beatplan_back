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

/**
 * Phase 10 step N.4 (PHASE10_CONTRACT §7.2, module B2): manager read / act mirrors on the phone — member day, live map
 * + timeline (audited, channel MOBILE), replanning events, team tasks, customer timeline. Same services as the web.
 */
const api = '/api/v1';
type S = { headers: Record<string, string> };

describeDb('Phase 10 — manager mobile mirrors (§7.2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let mgrId = '';

  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const post = (path: string, body: object, s: S, key: string = randomUUID()) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key })
      .send(body);
  const due = (days = 2) => new Date(Date.now() + days * 86_400_000).toISOString();

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10M');
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    // the field user checks in and starts a visit (member day blocks)
    const [r] = (
      await post(
        '/mobile/sync/push',
        {
          operations: [
            syncOp({
              entity: 'attendance',
              op: 'CREATE',
              payload: { date: A.today, checkInLat: 19.9976, checkInLng: 73.7899 },
            }),
          ],
        },
        field,
      ).expect(200)
    ).body.data.results as { status: string }[];
    expect(r!.status).toBe('ACCEPTED');
  });
  afterAll(async () => h?.close());

  it('member day: attendance, visits with joinable, tasks due, open exceptions; own team only', async () => {
    const task = (
      await post(
        '/mobile/tasks',
        {
          title: 'Collect cheque',
          categoryCode: 'SURVEY',
          dueAt: `${A.today}T23:30:00+05:30`,
          assignees: { userIds: [A.userId] },
        },
        mgrPhone,
      ).expect(200)
    ).body.data.tasks[0] as { id: string };
    const d = (await get(`/mobile/team/members/${A.userId}/day`, mgrPhone).expect(200)).body.data;
    expect(d).toMatchObject({ user: { id: A.userId, name: 'Field User' }, date: A.today });
    expect(d.attendance).toMatchObject({ state: 'CHECKED_IN', checkInAt: expect.any(String) as string });
    expect(Array.isArray(d.visits)).toBe(true);
    const today = await h.owner.visit.findMany({
      where: { tenantId: A.tenantId, userId: A.userId, plannedDate: new Date(`${A.today}T00:00:00Z`), deletedAt: null },
    });
    expect(d.visits.map((v: { visitId: string }) => v.visitId).sort()).toEqual(today.map((v) => v.id).sort());
    for (const v of d.visits as { joinable: boolean; customerName: string | null }[]) {
      expect(typeof v.joinable).toBe('boolean');
      expect(v.customerName).not.toBeNull();
    }
    if (d.visits.length) expect(d.visits.some((v: { joinable: boolean }) => v.joinable)).toBe(true);
    expect(d.tasks.map((t: { id: string }) => t.id)).toContain(task.id);
    expect(d.exceptions).toEqual([]);
    // another day: no attendance yet
    const old = (await get(`/mobile/team/members/${A.userId}/day?date=2026-01-05`, mgrPhone).expect(200)).body.data;
    expect(old.attendance).toMatchObject({ state: 'NOT_CHECKED_IN' });
    await get(`/mobile/team/members/${A.userId}/day?date=05-01-2026`, mgrPhone).expect(400);
    // unknown person / the admin above me → 404 (outside my reporting subtree)
    await get(`/mobile/team/members/${randomUUID()}/day`, mgrPhone).expect(404);
    const adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } })).id;
    await get(`/mobile/team/members/${adminId}/day`, mgrPhone).expect(404);
    // the same manager on the web session: /mobile routes are phone only
    await get(`/mobile/team/members/${A.userId}/day`, mgrWeb).expect(403);
  });

  it('live map + timeline on the phone: same shapes, every read written to location_access_audit with channel MOBILE', async () => {
    const before = await h.owner.locationAccessAudit.count({
      where: { tenantId: A.tenantId, actorUserId: mgrId, channel: 'MOBILE' },
    });
    const live = (await get('/mobile/tracking/live', mgrPhone).expect(200)).body.data;
    expect(Array.isArray(live)).toBe(true);
    const tl = (await get(`/mobile/tracking/timeline?userId=${A.userId}&date=${A.today}`, mgrPhone).expect(200)).body
      .data;
    expect(tl).toMatchObject({ userId: A.userId });
    const rows = await h.owner.locationAccessAudit.findMany({
      where: { tenantId: A.tenantId, actorUserId: mgrId, channel: 'MOBILE' },
      orderBy: { at: 'asc' },
    });
    expect(rows.length).toBeGreaterThanOrEqual(before + 2);
    expect(rows.map((r) => r.kind)).toEqual(expect.arrayContaining(['LIVE_VIEW']));
    expect(rows.some((r) => r.subjectUserId === A.userId)).toBe(true);
    // the field user has no gps.live.view
    const f = await get('/mobile/tracking/live', field).expect(403);
    expect(f.body.error.details.permission).toBe('gps.live.view');
  });

  it('replanning events: mark absent from the phone, list, detail, cancel (Idempotency-Key replay = one event)', async () => {
    const tomorrow = new Date(Date.parse(`${A.today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const key = randomUUID();
    const body = { userId: A.userId, fromDate: tomorrow, toDate: tomorrow, reason: 'SICK' };
    const c1 = (await post('/mobile/replanning-events', body, mgrPhone, key).expect(200)).body.data;
    const c2 = (await post('/mobile/replanning-events', body, mgrPhone, key).expect(200)).body.data;
    expect(c2.id).toBe(c1.id);
    expect(await h.owner.replanningEvent.count({ where: { tenantId: A.tenantId, userId: A.userId } })).toBe(1);
    const list = (await get('/mobile/replanning-events', mgrPhone).expect(200)).body;
    expect(list.data.map((e: { id: string }) => e.id)).toContain(c1.id);
    const det = (await get(`/mobile/replanning-events/${c1.id}`, mgrPhone).expect(200)).body.data;
    expect(det.id).toBe(c1.id);
    const x = (
      await post(
        `/mobile/replanning-events/${c1.id}/transitions`,
        { action: 'cancel', version: det.version },
        mgrPhone,
      ).expect(200)
    ).body.data;
    expect(x.status).toBeDefined();
    // the field user may not replan
    await post('/mobile/replanning-events', body, field).expect(403);
    await get(`/mobile/replanning-events/${c1.id}`, field).expect(403);
  });

  it('team tasks: create, scope=team / mine, detail, comment, reassign, supervisor cancel; field cannot create', async () => {
    const created = (
      await post(
        '/mobile/tasks',
        { title: 'Shelf photo', categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [A.userId] } },
        mgrPhone,
      ).expect(200)
    ).body.data.tasks[0] as { id: string; version: number };
    const team = (await get('/mobile/tasks?scope=team', mgrPhone).expect(200)).body;
    expect(team.data.map((t: { id: string }) => t.id)).toContain(created.id);
    expect(team.data.every((t: { assignee: { id: string } }) => t.assignee.id !== mgrId)).toBe(true);
    const mine = (await get('/mobile/tasks?scope=mine', mgrPhone).expect(200)).body;
    expect(mine.data.map((t: { id: string }) => t.id)).not.toContain(created.id);
    await get('/mobile/tasks?scope=everyone', mgrPhone).expect(400);
    const det = (await get(`/mobile/tasks/${created.id}`, mgrPhone).expect(200)).body.data;
    expect(det).toMatchObject({ id: created.id, title: 'Shelf photo' });
    const cm = (await post(`/mobile/tasks/${created.id}/comments`, { body: 'Front shelf only' }, mgrPhone).expect(200))
      .body.data;
    expect(cm.commentCount).toBe(1);
    // field sees it as mine and may comment, not create
    const fm = (await get('/mobile/tasks?scope=mine', field).expect(200)).body;
    expect(fm.data.map((t: { id: string }) => t.id)).toContain(created.id);
    await post(
      '/mobile/tasks',
      { title: 'x', categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [mgrId] } },
      field,
    ).expect(403);
    const re = (
      await post(
        `/mobile/tasks/${created.id}/reassign`,
        { version: cm.version, userId: mgrId, reason: 'Covering' },
        mgrPhone,
      ).expect(200)
    ).body.data;
    expect(re.assignee.id).toBe(mgrId);
    const other = (
      await post(
        '/mobile/tasks',
        { title: 'Cancel me', categoryCode: 'SURVEY', dueAt: due(), assignees: { userIds: [A.userId] } },
        mgrPhone,
      ).expect(200)
    ).body.data.tasks[0] as { id: string; version: number };
    const x = (
      await post(
        `/mobile/tasks/${other.id}/transitions`,
        { action: 'cancel', version: other.version, comment: 'Not needed' },
        mgrPhone,
      ).expect(200)
    ).body.data;
    expect(x.status).toBe('CANCELLED');
  });

  it('customer timeline: visits, tasks, notes newest first with a keyset cursor; out of scope → 404', async () => {
    const cid = A.customerIds[0]!;
    await post(
      '/mobile/tasks',
      {
        title: 'Timeline task',
        categoryCode: 'SURVEY',
        dueAt: due(),
        assignees: { userIds: [A.userId] },
        customerId: cid,
      },
      mgrPhone,
    ).expect(200);
    const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await post(`/admin/customers/${cid}/notes`, { text: 'Owner prefers mornings' }, admin).expect((r) => {
      if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
    });
    const all = (await get(`/mobile/customers/${cid}/timeline?limit=100`, mgrPhone).expect(200)).body.data as {
      items: { kind: string; at: string; refId: string; title: string }[];
      nextCursor: string | null;
    };
    const kinds = new Set(all.items.map((i) => i.kind));
    expect(kinds.has('TASK')).toBe(true);
    expect(kinds.has('NOTE')).toBe(true);
    const ats = all.items.map((i) => i.at);
    expect(ats).toEqual([...ats].sort().reverse());
    // paging one by one gives the same list
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 200; i++) {
      const p = (
        await get(`/mobile/customers/${cid}/timeline?limit=1${cursor ? `&cursor=${cursor}` : ''}`, mgrPhone).expect(200)
      ).body.data as {
        items: { refId: string; kind: string }[];
        nextCursor: string | null;
      };
      seen.push(...p.items.map((x) => `${x.kind}:${x.refId}`));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(all.items.map((x) => `${x.kind}:${x.refId}`));
    await get(`/mobile/customers/${cid}/timeline?cursor=nope`, mgrPhone).expect(400);
    await get(`/mobile/customers/${randomUUID()}/timeline`, mgrPhone).expect(404);
    // the field role holds no customer.record.view (it works its customers through the pull dataset)
    const f = await get(`/mobile/customers/${cid}/timeline`, field).expect(403);
    expect(f.body.error.details.permission).toBe('customer.record.view');

    // security audit L7: other people's visits only with visit.record.view (in its scope)
    const visit = await h.owner.visit.findFirstOrThrow({ where: { tenantId: A.tenantId, userId: A.userId } });
    const cv = visit.customerId;
    const visitIds = async (s: Session) =>
      (
        (await get(`/mobile/customers/${cv}/timeline?limit=100`, s).expect(200)).body.data as {
          items: { kind: string; refId: string }[];
        }
      ).items
        .filter((i) => i.kind === 'VISIT')
        .map((i) => i.refId);
    expect(await visitIds(mgrPhone)).toContain(visit.id);
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'MANAGER' } });
    await h.owner.role.update({
      where: { id: role.id },
      data: { permissionKeys: role.permissionKeys.filter((k) => k !== 'visit.record.view') },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    try {
      const m2 = await login(h, A.code, '9876543211');
      expect(await visitIds(m2)).not.toContain(visit.id);
    } finally {
      await h.owner.role.update({ where: { id: role.id }, data: { permissionKeys: role.permissionKeys } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    }
  });
});
