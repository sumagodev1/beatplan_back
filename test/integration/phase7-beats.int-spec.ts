import { randomUUID } from 'node:crypto';
import { ImportRunner } from '../../src/imports/import-runner.js';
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
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describeDb('Phase 7 — beats: CRUD, ordered customers, assignments, impact, mobile, import, transfer (§5)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let field: Session;
  let today = '';
  let beatId = '';
  let teamId = '';

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const send = (m: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}/admin${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const pullBeats = async (s: Session = field) => {
    const r = await h.http().get(`${api}/mobile/sync/pull`).query({ dataset: 'beats' }).set(s.headers).expect(200);
    return r.body.data.changes as { id: string; deleted: boolean; record?: Record<string, unknown> }[];
  };
  const upload = (csv: string, q: string) =>
    h
      .http()
      .post(`${api}/admin/imports/beat?${q}`)
      .set(admin.headers)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from(csv));
  const waitJob = async (id: string) => {
    await h.app.get(ImportRunner).idle();
    return (await get(`/imports/${id}`).expect(200)).body.data as Record<string, unknown>;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P7B');
    B = await seedTestTenant(h, 'P7E');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    const v = await h.owner.visit.findFirstOrThrow({ where: { tenantId: A.tenantId } });
    today = v.plannedDate.toISOString().slice(0, 10);
    teamId = (await h.owner.team.findFirstOrThrow({ where: { tenantId: A.tenantId, deletedAt: null } })).id;
  });
  afterAll(async () => h.close());

  it('create (generated code, ordered customers), list, detail; validation; duplicate code; isolation', async () => {
    const bad = await send('post', '/beats', {
      name: 'X',
      frequencyCode: 'NOPE',
      preferredDays: ['MON'],
      customerIds: [A.customerIds[0], A.customerIds[0]],
    }).expect(400);
    expect(bad.body.error.details.map((i: { path: string; code: string }) => `${i.path}:${i.code}`).sort()).toEqual([
      'customerIds:DUPLICATE',
      'frequencyCode:NOT_IN_LIST',
    ]);
    await send('post', '/beats', { name: 'X', preferredDays: ['XYZ'] }).expect(400);
    const b = (
      await send('post', '/beats', {
        name: 'Nashik Road Monday',
        territoryNodeId: A.nodeIds.TERRITORY!.city,
        preferredDays: ['THU', 1],
        frequencyCode: 'WEEKLY',
        priorityCode: 'HIGH',
        customerIds: [A.customerIds[2], A.customerIds[0], A.customerIds[1]],
        reason: 'New beat',
      }).expect(200)
    ).body.data;
    beatId = b.id;
    expect(b).toMatchObject({
      code: 'BEAT-0001',
      preferredDays: ['MON', 'THU'],
      frequencyCode: 'WEEKLY',
      frequency: 'WEEKLY',
      priorityCode: 'HIGH',
      territoryName: 'Nashik City',
      customerCount: 3,
      active: true,
      version: 1,
      assignees: [],
    });
    expect(b.customers.map((c: { customerId: string; sequence: number }) => [c.customerId, c.sequence])).toEqual([
      [A.customerIds[2], 1],
      [A.customerIds[0], 2],
      [A.customerIds[1], 3],
    ]);
    expect(b.history[0]).toMatchObject({ action: 'CREATED', reason: 'New beat' });
    const dup = await send('post', '/beats', { code: 'beat-0001', name: 'Y' }).expect(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'code' } });
    const list = (await get('/beats?q=nashik').expect(200)).body;
    expect(list.data.map((x: { id: string }) => x.id)).toEqual([beatId]);
    expect(list.pagination.total).toBe(1);
    await get(`/beats/${beatId}`, adminB).expect(404);
    expect((await get('/beats', adminB).expect(200)).body.data).toEqual([]);
    // the customer shows its beats
    const cust = (await get(`/customers/${A.customerIds[0]}`).expect(200)).body.data;
    expect(cust.beats).toEqual([{ id: beatId, code: 'BEAT-0001', name: 'Nashik Road Monday', sequence: 2 }]);
    expect((await get(`/customers?beatId=${beatId}`).expect(200)).body.data).toHaveLength(3);
  });

  it('assign → mobile pull + GET /mobile/beats; overlap refused; team assignment', async () => {
    const d0 = (await get(`/beats/${beatId}`).expect(200)).body.data;
    await send('post', `/beats/${beatId}/assignments`, {
      kind: 'USER',
      targetId: A.userId,
      effectiveFrom: shift(today, -1),
      version: d0.version,
      reason: 'x',
    }).expect(400);
    const a = (
      await send('post', `/beats/${beatId}/assignments`, {
        kind: 'USER',
        targetId: A.userId,
        effectiveFrom: today,
        version: d0.version,
        reason: 'Rahul covers it',
      }).expect(200)
    ).body.data;
    expect(a.assignees).toEqual([
      expect.objectContaining({
        kind: 'USER',
        targetId: A.userId,
        name: 'Field User',
        effectiveFrom: today,
        effectiveTo: null,
      }),
    ]);
    const ov = await send('post', `/beats/${beatId}/assignments`, {
      kind: 'USER',
      targetId: A.userId,
      effectiveFrom: shift(today, 5),
      version: a.version,
      reason: 'x',
    }).expect(409);
    expect(ov.body.error.details.reason).toBe('OVERLAP');
    const t = (
      await send('post', `/beats/${beatId}/assignments`, {
        kind: 'TEAM',
        targetId: teamId,
        effectiveFrom: shift(today, 10),
        version: a.version,
        reason: 'Team backup',
      }).expect(200)
    ).body.data;
    expect(t.assignees).toHaveLength(2);

    const ch = await pullBeats();
    const rec = ch.find((c) => c.id === beatId)!;
    expect(rec.deleted).toBe(false);
    expect(rec.record).toMatchObject({
      code: 'BEAT-0001',
      preferredDays: ['MON', 'THU'],
      frequency: 'WEEKLY',
      customerIds: [A.customerIds[2], A.customerIds[0], A.customerIds[1]],
      customers: [
        { customerId: A.customerIds[2], sequence: 1 },
        { customerId: A.customerIds[0], sequence: 2 },
        { customerId: A.customerIds[1], sequence: 3 },
      ],
      assignment: { effectiveFrom: today, effectiveTo: null, via: 'EMPLOYEE' },
      version: t.version,
    });
    const on = (await h.http().get(`${api}/mobile/beats?date=${today}`).set(field.headers).expect(200)).body.data;
    expect(on.map((x: { id: string }) => x.id)).toEqual([beatId]);
    const before = (
      await h
        .http()
        .get(`${api}/mobile/beats?date=${shift(today, -1)}`)
        .set(field.headers)
        .expect(200)
    ).body.data;
    expect(before).toEqual([]);
    // the web portal cannot call the mobile route
    await h.http().get(`${api}/mobile/beats`).set(admin.headers).expect(403);
  });

  it('customer list change: impact preview, 409 without confirmation, history; deactivate impact', async () => {
    const d = (await get(`/beats/${beatId}`).expect(200)).body.data;
    // the seeded visits of today belong to the field user for customers 0…4
    const next = [A.customerIds[1], A.customerIds[3]];
    const pv = (await send('post', `/beats/${beatId}/impact`, { op: 'SEQUENCE', customerIds: next }).expect(200)).body
      .data;
    expect(pv).toMatchObject({ customersAdded: 1, customersRemoved: 2, customers: 2, planItems: 0 });
    expect(pv.futureVisits).toBeGreaterThanOrEqual(2);
    const no = await send('put', `/beats/${beatId}/customers`, {
      customerIds: next,
      version: d.version,
      reason: 'x',
    }).expect(409);
    expect(no.body.error).toMatchObject({
      code: 'IMPACT_CONFIRMATION_REQUIRED',
      details: { impact: { customersRemoved: 2 } },
    });
    const ok = (
      await send('put', `/beats/${beatId}/customers`, {
        customerIds: next,
        version: d.version,
        reason: 'Split',
        confirmImpact: true,
      }).expect(200)
    ).body.data;
    expect(ok.customers.map((c: { customerId: string }) => c.customerId)).toEqual(next);
    expect(ok.history[0]).toMatchObject({
      action: 'CUSTOMERS_CHANGED',
      changes: { added: [A.customerIds[3]], removed: [A.customerIds[2], A.customerIds[0]] },
    });
    await send('put', `/beats/${beatId}/customers`, { customerIds: next, version: d.version, reason: 'x' }).expect(409);
    // deactivation of a customer counts its beats
    const ci = (await send('post', `/customers/${A.customerIds[3]}/deactivate/preview`, {}).expect(200)).body.data;
    expect(ci.beats).toBe(1);
    // beat deactivation: impact on open visits of its customers
    const di = (await send('post', `/beats/${beatId}/impact`, { op: 'DEACTIVATE' }).expect(200)).body.data;
    expect(di.futureVisits).toBeGreaterThanOrEqual(1);
    await send('patch', `/beats/${beatId}`, { active: false, version: ok.version, reason: 'x' }).expect(409);
    const off = (
      await send('patch', `/beats/${beatId}`, {
        active: false,
        version: ok.version,
        reason: 'Paused',
        confirmImpact: true,
      }).expect(200)
    ).body.data;
    expect(off).toMatchObject({ active: false });
    expect(off.history[0].action).toBe('DEACTIVATED');
    const on = (
      await send('patch', `/beats/${beatId}`, { active: true, version: off.version, reason: 'Back' }).expect(200)
    ).body.data;
    expect(on.active).toBe(true);
  });

  it('end an assignment → tombstone on the phone; past-date read keeps it', async () => {
    const d = (await get(`/beats/${beatId}`).expect(200)).body.data;
    const mine = d.assignees.find((x: { kind: string }) => x.kind === 'USER');
    const ended = (
      await send('post', `/beats/${beatId}/assignments/${mine.id}/end`, {
        effectiveTo: shift(today, -1),
        version: d.version,
        reason: 'Moved',
        confirmImpact: true,
      }).expect(200)
    ).body.data;
    // it started today: ending it before it ran cancels it
    expect(ended.assignmentHistory.find((x: { id: string }) => x.id === mine.id).effectiveTo).toBe(shift(today, -1));
    // still a team member? the team assignment starts in 10 days → the beat comes back then
    const ch = await pullBeats();
    const rec = ch.find((c) => c.id === beatId)!;
    if (rec.deleted) expect(rec.record).toBeUndefined();
    else expect(rec.record).toMatchObject({ assignment: { via: 'TEAM', effectiveFrom: shift(today, 10) } });
    await send('post', `/beats/${beatId}/assignments/${mine.id}/end`, { version: ended.version, reason: 'x' }).expect(
      409,
    );
  });

  it('team membership change alone moves the beat in / out of the phone delta (§11.7.7)', async () => {
    type Ch = { id: string; deleted: boolean; record?: { assignment?: { via: string } } };
    const pullFrom = async (cursor?: string) => {
      const changes: Ch[] = [];
      let c = cursor;
      for (;;) {
        const r = await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query(c === undefined ? { dataset: 'beats' } : { dataset: 'beats', cursor: c })
          .set(field.headers)
          .expect(200);
        changes.push(...(r.body.data.changes as Ch[]));
        c = r.body.data.nextCursor as string;
        if (!r.body.data.hasMore) return { changes, cursor: c };
      }
    };
    const team = (await send('post', '/teams', { code: 'T-BEAT', name: 'Beat team', reason: 'x' }).expect(200)).body
      .data as { id: string };
    const b = (await send('post', '/beats', { name: 'Team beat', reason: 'x' }).expect(200)).body.data;
    const asg = (
      await send('post', `/beats/${b.id}/assignments`, {
        kind: 'TEAM',
        targetId: team.id,
        effectiveFrom: today,
        version: b.version,
        reason: 'team covers it',
      }).expect(200)
    ).body.data as { version: number };
    let p = await pullFrom();
    expect(p.changes.find((c) => c.id === b.id)).toBeUndefined();
    // joins the team today → the next delta brings the beat (no write on the beat itself)
    await send('post', `/teams/${team.id}/members`, {
      add: [{ userId: A.userId, isPrimary: false }],
      reason: 'join',
    }).expect(200);
    p = await pullFrom(p.cursor);
    expect(p.changes.find((c) => c.id === b.id)).toMatchObject({
      deleted: false,
      record: { assignment: { via: 'TEAM' } },
    });
    // removed the same day (the membership row is deleted) → the next delta removes it
    await send('post', `/teams/${team.id}/members`, { remove: [A.userId], reason: 'oops' }).expect(200);
    p = await pullFrom(p.cursor);
    expect(p.changes.find((c) => c.id === b.id)).toMatchObject({ deleted: true });
    expect(await h.owner.teamMembershipRemoval.count({ where: { teamId: team.id, userId: A.userId } })).toBe(1);
    // a running membership (since yesterday) that ends → tombstone too
    await h.owner.teamMembership.create({
      data: {
        tenantId: A.tenantId,
        teamId: team.id,
        userId: A.userId,
        isPrimary: false,
        effectiveFrom: new Date(`${shift(today, -1)}T00:00:00Z`),
      },
    });
    p = await pullFrom(p.cursor);
    expect(p.changes.find((c) => c.id === b.id)).toMatchObject({ deleted: false });
    await send('post', `/teams/${team.id}/members`, { remove: [A.userId], reason: 'left' }).expect(200);
    p = await pullFrom(p.cursor);
    expect(p.changes.find((c) => c.id === b.id)).toMatchObject({ deleted: true });
    // the beat itself did not change version (membership is not a beat edit)
    expect((await get(`/beats/${b.id}`).expect(200)).body.data.version).toBe(asg.version);
  });

  it('transfer moves beat assignments with history; exit unassigns', async () => {
    const b2 = (
      await send('post', '/beats', { name: 'Transfer beat', customerIds: [A.customerIds[4]], reason: 'x' }).expect(200)
    ).body.data;
    const a = (
      await send('post', `/beats/${b2.id}/assignments`, {
        kind: 'USER',
        targetId: A.userId,
        effectiveFrom: today,
        version: b2.version,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const dep = (await get(`/employees/${A.userId}/dependents`).expect(200)).body.data;
    expect(dep.groups.find((g: { group: string }) => g.group === 'beats')).toMatchObject({
      count: 1,
      modes: ['KEEP', 'REASSIGN', 'UNASSIGN'],
    });
    const done = (
      await send('post', `/employees/${A.userId}/transfer`, {
        territories: { primaryNodeId: A.nodeIds.TERRITORY!.state, additionalNodeIds: [] },
        reassignments: [
          { group: 'beats', mode: 'REASSIGN', toUserId: A.managerId },
          { group: 'customers', mode: 'REASSIGN', toUserId: A.managerId },
        ],
        reason: 'Promotion',
      }).expect(200)
    ).body.data;
    const from = done.effectiveFrom as string;
    const d = (await get(`/beats/${b2.id}`).expect(200)).body.data;
    expect(d.version).toBe(a.version + 1);
    expect(d.assignees.map((x: { targetId: string; effectiveFrom: string }) => [x.targetId, x.effectiveFrom])).toEqual([
      [A.managerId, from],
    ]);
    expect(d.history[0]).toMatchObject({ action: 'REASSIGNED', reason: null, systemReason: 'HANDED_OVER' });
    // customers: assignment rows + history
    const cid = A.customerIds[4]!;
    const rows = await h.owner.customerAssignment.findMany({
      where: { customerId: cid },
      orderBy: { validFrom: 'asc' },
    });
    expect(rows.map((r) => [r.userId, r.validTo === null])).toEqual([
      [A.userId, false],
      [A.managerId, true],
    ]);
    const ch = (await get(`/customers/${cid}/history`).expect(200)).body.data;
    expect(ch[0]).toMatchObject({
      action: 'REASSIGNED',
      reason: null,
      systemReason: 'HANDED_OVER',
      source: 'SYSTEM',
    });
  });

  it('BEAT import: creates beats, error report, idempotent re-import; assignment by employee code', async () => {
    const codes = await h.owner.customer.findMany({
      where: { tenantId: A.tenantId, id: { in: A.customerIds } },
      select: { code: true },
      orderBy: { code: 'asc' },
    });
    const c = codes.map((x) => x.code!);
    const csv = [
      'beat_code,beat_name,customer_code,sequence,territory_code,preferred_days,frequency,priority,assigned_employee_code',
      `IMP-B1,Imported one,${c[0]},1,NSK,MON;WED,WEEKLY,HIGH,EMP-1`,
      `IMP-B1,,${c[1]},2,,,,,`,
      `IMP-B1,,${c[2]},,,,,,`,
      `IMP-B2,,${c[0]},1,,,,,`, // new beat without a name
      `IMP-B1,,NOPE,3,,,,,`,
      `IMP-B1,,${c[3]},2,,,,,`, // sequence twice in the file
    ].join('\n');
    const job = (await upload(csv, 'fileName=b.csv&mode=COMMIT').expect(202)).body.data;
    const done = await waitJob(job.id);
    expect(done).toMatchObject({ status: 'DONE', totalRows: 6, invalidRows: 3, createdCount: 1, updatedCount: 2 });
    const report = (await get(`/imports/${job.id}/errors.csv`).expect(200)).text;
    expect(report).toContain('beat_name,REQUIRED');
    expect(report).toContain('customer_code,NOT_FOUND');
    expect(report).toContain('sequence,DUPLICATE_IN_FILE');
    const beat = await h.owner.beat.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'IMP-B1' } });
    expect(beat).toMatchObject({ name: 'Imported one', preferredDays: [1, 3], frequency: 'WEEKLY', priority: 'HIGH' });
    const members = await h.owner.beatCustomer.findMany({ where: { beatId: beat.id }, orderBy: { sequence: 'asc' } });
    expect(members.map((m) => m.sequence)).toEqual([1, 2, 3]);
    expect(await h.owner.beatAssignment.count({ where: { beatId: beat.id, userId: A.userId } })).toBe(1);
    const again = (await upload(csv, 'fileName=b.csv&mode=COMMIT').expect(202)).body.data;
    expect(await waitJob(again.id)).toMatchObject({
      status: 'DONE',
      createdCount: 0,
      updatedCount: 0,
      unchangedCount: 3,
    });
    expect(await h.owner.beatCustomer.count({ where: { beatId: beat.id } })).toBe(3);
    expect(await h.owner.beatAssignment.count({ where: { beatId: beat.id } })).toBe(1);
  });
});
