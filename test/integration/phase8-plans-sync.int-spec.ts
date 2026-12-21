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

const api = '/api/v1';
type Change = { entity: string; id: string; version: number; deleted: boolean; record?: Record<string, unknown> };
type PlanRecord = {
  id: string;
  kind: string;
  status: string;
  items: { id: string; customerId: string; state: string; visitId: string | null }[];
};

describeDb('Phase 8 module 7 — plans sync dataset, restructure moves planning work, active customer filter', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let field: Session;
  let fieldB: Session;
  let weekId = '';
  let dayId = '';
  let cursor = '';

  const send = (m: 'post' | 'put', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session = admin) => h.http().get(`${api}${path}`).set(s.headers);
  const pull = async (s: Session, from?: string) => {
    const changes: Change[] = [];
    let cur = from;
    for (let i = 0; i < 50; i++) {
      const r = (
        await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query({ dataset: 'plans', ...(cur ? { cursor: cur } : {}) })
          .set(s.headers)
          .expect(200)
      ).body.data as { changes: Change[]; nextCursor: string; hasMore: boolean };
      changes.push(...r.changes);
      cur = r.nextCursor;
      if (!r.hasMore) break;
    }
    return { changes, cursor: cur! };
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8S');
    B = await seedTestTenant(h, 'P8T');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    fieldB = await login(h, B.code);
    await h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { beat: { approvalRequired: false } } },
    });
    await h.owner.visit.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'CANCELLED' } });
    const week = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: A.today,
          ownerUserId: A.userId,
          items: [0, 1].map((i) => ({ itemType: 'VISIT', customerId: A.customerIds[i], date: A.today })),
        },
        mgr,
      ).expect(200)
    ).body.data;
    weekId = week.id;
    await send('post', `/admin/plans/${week.id}/transitions`, { action: 'submit', version: week.version }, mgr).expect(
      200,
    );
    await send('post', '/admin/planning/daily/generate', { date: A.today }, mgr).expect(200);
    await send('post', '/admin/planning/daily/publish', { date: A.today }, mgr).expect(200);
  });
  afterAll(async () => h.close());

  it('full pull: my weekly + daily plan with items; incremental pull after a visit is missed; tombstone', async () => {
    const first = await pull(field);
    const recs = first.changes.filter((c) => !c.deleted);
    expect(recs.every((c) => c.entity === 'plan')).toBe(true);
    const kinds = Object.fromEntries(recs.map((c) => [(c.record as PlanRecord).kind, c.record as PlanRecord]));
    expect(kinds.WEEK?.id).toBe(weekId);
    expect(kinds.WEEK?.items).toHaveLength(2);
    expect(kinds.DAY?.status).toBe('IN_PROGRESS'); // published daily plan of today runs
    dayId = kinds.DAY!.id;
    cursor = first.cursor;
    expect((await pull(field, cursor)).changes).toHaveLength(0);

    // the visit of customer 1 is missed → its daily + weekly item change → both plans pulled again
    const v = kinds.DAY!.items.find((i) => i.customerId === A.customerIds[1])!.visitId!;
    const r = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(field.headers)
      .send({
        operations: [
          syncOp({
            entity: 'visit',
            entityId: v,
            op: 'ACTION',
            action: 'mark_missed',
            baseVersion: 1,
            payload: { missedReason: 'SHOP_CLOSED' },
          }),
        ],
      })
      .expect(200);
    expect(r.body.data.results[0].status).toBe('ACCEPTED');
    const next = await pull(field, cursor);
    expect(next.changes.map((c) => c.id).sort()).toEqual([weekId, dayId].sort());
    const day = next.changes.find((c) => c.id === dayId)!.record as PlanRecord;
    expect(day.items.find((i) => i.customerId === A.customerIds[1])!.state).toBe('MISSED');

    // a plan that disappears (deleted) → tombstone
    await h.owner.plan.update({ where: { id: dayId }, data: { deletedAt: new Date(), updatedAt: new Date() } });
    const gone = await pull(field, next.cursor);
    expect(gone.changes).toEqual([expect.objectContaining({ id: dayId, deleted: true })]);
    expect(gone.changes[0]!.record).toBeUndefined();
    await h.owner.plan.update({ where: { id: dayId }, data: { deletedAt: null } });
  });

  it('isolation: other tenant / other person see nothing; module off; manager (web) refused', async () => {
    expect((await pull(fieldB)).changes).toHaveLength(0);
    await h
      .http()
      .get(`${api}/mobile/sync/pull`)
      .query({ dataset: 'plans' })
      .set(mgr.headers)
      .expect((res) => expect([401, 403]).toContain(res.status));
    const ent = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'beat_planning', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    try {
      const off = await h
        .http()
        .get(`${api}/mobile/sync/pull`)
        .query({ dataset: 'plans' })
        .set(field.headers)
        .expect(403);
      expect(off.body.error.code).toBe('MODULE_NOT_ENABLED');
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    }
  });

  it('customers: active=true keeps statuses marked active in the master, active=false the others', async () => {
    await h.owner.customer.update({ where: { id: A.customerIds[4] }, data: { status: 'INACTIVE' } });
    const ids = async (q: string) =>
      ((await get(`/admin/customers?pageSize=200${q}`).expect(200)).body.data as { id: string }[]).map((c) => c.id);
    const all = await ids('');
    const active = await ids('&active=true');
    const inactive = await ids('&active=false');
    expect(active).not.toContain(A.customerIds[4]);
    expect(inactive).toEqual([A.customerIds[4]]);
    expect(active.length + inactive.length).toBe(all.length);
    await get('/admin/customers?active=yes').expect(400);
  });

  it('REMOVE_LEVEL: month plan + target of a removed node move to the parent (history); shares to it are kept', async () => {
    const nodes = A.nodeIds.ORG_REPORTING!;
    const month = (await send('post', '/admin/plans', { kind: 'MONTH', date: A.today, nodeId: nodes.team }).expect(200))
      .body.data;
    const teamTarget = (
      await send('post', '/admin/targets', {
        periodKind: 'MONTH',
        typeCode: 'SALES',
        value: 50,
        nodeId: nodes.team,
      }).expect(200)
    ).body.data;
    const mgrTarget = (
      await send('post', '/admin/targets', {
        periodKind: 'MONTH',
        typeCode: 'VISIT',
        value: 40,
        nodeId: nodes.mgr,
      }).expect(200)
    ).body.data;
    await send('put', `/admin/targets/${mgrTarget.id}/allocations`, {
      version: mgrTarget.version,
      allocations: [{ nodeId: nodes.team, value: 30 }],
    }).expect(200);

    // Phase 9 (§7): an open task tied to the removed node moves with it
    const task = await h.owner.task.create({
      data: {
        tenantId: A.tenantId,
        batchId: randomUUID(),
        title: 'Node task',
        categoryCode: 'SURVEY',
        dueAt: new Date(Date.now() + 86_400_000),
        assigneeUserId: A.userId,
        territoryNodeId: nodes.team,
        status: 'OPEN',
      },
    });
    const levels = (await get('/admin/hierarchy/trees/ORG_REPORTING/levels').expect(200)).body.data as {
      id: string;
      key: string;
    }[];
    const team = levels.at(-1)!;
    const body = { operation: 'REMOVE_LEVEL', levelId: team.id, reason: 'no teams' };
    const pv = (await send('post', '/admin/hierarchy/trees/ORG_REPORTING/restructure/preview', body).expect(200)).body
      .data;
    const warn = (pv.impact.warnings as { code: string; params: Record<string, unknown> }[]).find((w) =>
      w.code.startsWith('PLANNING_WORK'),
    );
    expect(warn).toMatchObject({ code: 'PLANNING_WORK_KEPT', params: { plans: 1, targets: 1, tasks: 1, kept: 1 } });
    // preview changed nothing
    expect((await h.owner.plan.findUniqueOrThrow({ where: { id: month.id } })).nodeId).toBe(nodes.team);
    await send('post', '/admin/hierarchy/trees/ORG_REPORTING/restructure/apply', {
      ...body,
      previewToken: pv.previewToken,
    }).expect(200);
    expect((await h.owner.plan.findUniqueOrThrow({ where: { id: month.id } })).nodeId).toBe(nodes.mgr);
    expect((await h.owner.target.findUniqueOrThrow({ where: { id: teamTarget.id } })).nodeId).toBe(nodes.mgr);
    const hist = await h.owner.targetHistory.findMany({ where: { targetId: teamTarget.id, action: 'NODE_MOVED' } });
    expect(hist).toHaveLength(1);
    const pver = await h.owner.planVersion.findMany({ where: { planId: month.id, action: 'NODE_MOVED' } });
    expect(pver).toHaveLength(1);
    const share = await h.owner.targetAllocation.findFirstOrThrow({ where: { targetId: mgrTarget.id } });
    expect(share.nodeId).toBe(nodes.team); // kept for the manager to re-allocate
    expect((await h.owner.task.findUniqueOrThrow({ where: { id: task.id } })).territoryNodeId).toBe(nodes.mgr);
    expect(await h.owner.taskHistory.count({ where: { taskId: task.id, kind: 'UPDATED' } })).toBe(1);
  });
});
