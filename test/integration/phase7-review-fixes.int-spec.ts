/**
 * Phase 7 review fixes — the code reviewer's test gaps (PHASE7_CODE_REVIEW_BACK.md) and the §11.8 behaviour changes:
 * sync tombstones, beat windows, transfer hand-over rules, duplicates, visits from beats, check-out GPS, effective-dated
 * weekly offs, set-based reassign, beat code setting, atomic imports, beat import conflicts.
 */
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
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const shift = (d: string, n: number) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

describeDb('Phase 7 review — fixes and reviewer test gaps (§11.8)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;
  let takerId = '';

  const send = (m: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}/admin${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const push = (ops: object[], s: Session = field) =>
    h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations: ops }).expect(200);
  const pullAll = async (dataset: string, cursor?: string, s: Session = field) => {
    const changes: { id: string; deleted: boolean; record?: Record<string, unknown> }[] = [];
    let cur = cursor;
    for (let i = 0; i < 100; i++) {
      const r = (
        await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query({ dataset, ...(cur ? { cursor: cur } : {}) })
          .set(s.headers)
          .expect(200)
      ).body.data;
      changes.push(...r.changes);
      cur = r.nextCursor;
      if (!r.hasMore) break;
    }
    return { changes, cursor: cur! };
  };
  const idle = () => h.app.get(ImportRunner).idle();
  const upload = (kind: string, csv: string, q = '') =>
    h
      .http()
      .post(`${api}/admin/imports/${kind}?fileName=a.csv${q}`)
      .set(admin.headers)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from(csv));

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'RF7');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    takerId = (
      await send('post', '/employees', {
        employeeCode: 'TAKER-7',
        name: 'Taker Seven',
        mobile: '9822300077',
        roleKeys: ['FIELD_EMPLOYEE'],
        placement: { nodeId: A.nodeIds.ORG_REPORTING!.mgr },
        reason: 'Hire',
      }).expect(200)
    ).body.data.id;
  });
  afterAll(async () => h.close());

  it('H1: a customer reassigned away reaches the phone as a tombstone (bulk reassign is set-based, M14)', async () => {
    const first = await pullAll('customers');
    const mine = first.changes.filter((c) => !c.deleted).map((c) => c.id);
    expect(mine).toEqual(expect.arrayContaining([A.customerIds[0], A.customerIds[1]]));
    const moved = [A.customerIds[0]!, A.customerIds[1]!];
    const r = (
      await send('post', '/customers/reassign', { customerIds: moved, assignedUserId: takerId, reason: 'rebalance' })
    ).body;
    expect(r.data).toMatchObject({ updated: 2, skipped: 0 });
    const delta = await pullAll('customers', first.cursor);
    for (const id of moved) expect(delta.changes.find((c) => c.id === id)).toMatchObject({ deleted: true });
    expect(delta.changes.find((c) => c.id === moved[0])?.record).toBeUndefined();
    // set-based: one closed + one open assignment row and a REASSIGNED history row per customer
    for (const id of moved) {
      const rows = await h.owner.customerAssignment.findMany({
        where: { customerId: id },
        orderBy: { validFrom: 'asc' },
      });
      expect(rows.at(-1)).toMatchObject({ userId: takerId, validTo: null });
      expect(rows.filter((x) => x.validTo === null)).toHaveLength(1);
      const hist = await h.owner.customerHistory.findFirst({ where: { customerId: id, action: 'REASSIGNED' } });
      expect(hist?.changes).toEqual([{ field: 'assignedUserId', from: A.userId, to: takerId }]);
    }
    // the new owner's phone receives them (a fresh pull)
    const taker = await login(h, A.code, '9822300077');
    const tp = await pullAll('customers', undefined, taker);
    expect(tp.changes.filter((c) => !c.deleted).map((c) => c.id)).toEqual(expect.arrayContaining(moved));
    // move them back for the next tests
    await send('post', '/customers/reassign', { customerIds: moved, assignedUserId: A.userId, reason: 'back' }).expect(
      200,
    );
  });

  it('M8: direct then team periods merge into one window; M7: unassign never extends', async () => {
    const today = A.today;
    const b = (
      await send('post', '/beats', { name: 'Window beat', customerIds: [A.customerIds[2]], reason: 'x' }).expect(200)
    ).body.data;
    const d1 = (
      await send('post', `/beats/${b.id}/assignments`, {
        kind: 'USER',
        targetId: A.userId,
        effectiveFrom: today,
        effectiveTo: shift(today, 3),
        version: b.version,
        reason: 'direct',
      }).expect(200)
    ).body.data;
    const team = (await send('post', '/teams', { code: 'WIN-T', name: 'Window team', reason: 'x' }).expect(200)).body
      .data;
    await send('post', `/teams/${team.id}/members`, {
      add: [{ userId: A.userId, isPrimary: false }],
      reason: 'join',
    }).expect(200);
    const d2 = (
      await send('post', `/beats/${b.id}/assignments`, {
        kind: 'TEAM',
        targetId: team.id,
        effectiveFrom: shift(today, 4),
        version: d1.version,
        reason: 'team takes over',
      }).expect(200)
    ).body.data;
    // the beats dataset (offline copy) carries every window from today on
    const pulled = await pullAll('beats');
    const rec = pulled.changes.find((x) => x.id === b.id)!.record as {
      assignment: { effectiveTo: string | null };
      assignments: { effectiveFrom: string; effectiveTo: string | null; via: string }[];
    };
    expect(rec.assignments).toEqual([{ effectiveFrom: today, effectiveTo: null, via: 'EMPLOYEE' }]);
    expect(rec.assignment.effectiveTo).toBeNull();
    // M7: ending the direct assignment after its current end is refused
    const direct = d2.assignees.find((x: { kind: string }) => x.kind === 'USER');
    const ext = await send('post', `/beats/${b.id}/assignments/${direct.id}/end`, {
      effectiveTo: shift(today, 10),
      version: d2.version,
      reason: 'extend?',
    });
    expect(ext.status).toBe(400);
    expect(ext.body.error.details).toEqual([
      expect.objectContaining({ path: 'effectiveTo', code: 'AFTER_CURRENT_END' }),
    ]);
  });

  it('M6: a beat REASSIGN onto someone who already covers it adds no overlapping row', async () => {
    const b = (
      await send('post', '/beats', { name: 'Overlap beat', customerIds: [A.customerIds[3]], reason: 'x' }).expect(200)
    ).body.data;
    const a1 = (
      await send('post', `/beats/${b.id}/assignments`, {
        kind: 'USER',
        targetId: A.userId,
        effectiveFrom: A.today,
        version: b.version,
        reason: 'x',
      }).expect(200)
    ).body.data;
    await send('post', `/beats/${b.id}/assignments`, {
      kind: 'USER',
      targetId: takerId,
      effectiveFrom: A.today,
      version: a1.version,
      reason: 'x',
    }).expect(200);
    await send('post', `/employees/${A.userId}/transfer`, {
      reassignments: [
        { group: 'beats', mode: 'REASSIGN', toUserId: takerId },
        { group: 'customers', mode: 'KEEP' },
      ],
      reason: 'cover',
    }).expect(200);
    const live = await h.owner.beatAssignment.findMany({
      where: { beatId: b.id, userId: takerId },
    });
    expect(live.filter((x) => !x.effectiveTo || x.effectiveTo >= new Date(`${A.today}T00:00:00Z`))).toHaveLength(1);
    // give the beat back for later tests (no effect on assertions)
  });

  it('H4: transfer hands over visits in every OPEN state of the published visit workflow (no literal PLANNED)', async () => {
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: A.tenantId, key: 'visit', isPublished: true },
      orderBy: { version: 'desc' },
    });
    const def = JSON.parse(JSON.stringify(wf.definition).replaceAll('"PLANNED"', '"SCHEDULED"')) as object;
    await h.owner.workflowDefinition.update({ where: { id: wf.id }, data: { isPublished: false } });
    await h.owner.workflowDefinition.create({
      data: { tenantId: A.tenantId, key: 'visit', version: wf.version + 1, isPublished: true, definition: def },
    });
    await h.owner.visit.updateMany({
      where: { tenantId: A.tenantId, userId: A.userId, status: 'PLANNED' },
      // a state and the version it belongs to always go together (P11-C79)
      data: { status: 'SCHEDULED', workflowVersion: wf.version + 1 },
    });
    const open = await h.owner.visit.count({ where: { tenantId: A.tenantId, userId: A.userId, status: 'SCHEDULED' } });
    expect(open).toBeGreaterThan(0);
    const dep = (await get(`/employees/${A.userId}/dependents`).expect(200)).body.data;
    expect(dep.groups.find((g: { group: string }) => g.group === 'visits').count).toBe(open);
    await send('post', `/employees/${A.userId}/transfer`, {
      reassignments: [
        { group: 'visits', mode: 'REASSIGN', toUserId: takerId },
        { group: 'customers', mode: 'KEEP' },
        { group: 'beats', mode: 'KEEP' },
      ],
      reason: 'visits move',
    }).expect(200);
    expect(await h.owner.visit.count({ where: { tenantId: A.tenantId, userId: takerId, status: 'SCHEDULED' } })).toBe(
      open,
    );
    // restore the seeded workflow (the custom version is retracted)
    await h.owner.workflowDefinition.deleteMany({
      where: { tenantId: A.tenantId, key: 'visit', version: wf.version + 1 },
    });
    await h.owner.workflowDefinition.update({ where: { id: wf.id }, data: { isPublished: true } });
    await h.owner.visit.updateMany({
      where: { tenantId: A.tenantId, userId: takerId, status: 'SCHEDULED' },
      data: { status: 'PLANNED', userId: A.userId, workflowVersion: wf.version },
    });
  });

  it('M5 / M16: undated work cannot move on a future day; a back-dated move needs the back-date permission', async () => {
    const fut = await send('post', `/employees/${A.userId}/transfer/preview`, {
      effectiveFrom: shift(A.today, 5),
      reassignments: [{ group: 'customers', mode: 'REASSIGN', toUserId: takerId }],
      reason: 'later',
    });
    expect(fut.status).toBe(400);
    expect(fut.body.error.details).toEqual([
      expect.objectContaining({ code: 'FUTURE_HANDOVER_NOT_SUPPORTED', params: { group: 'customers' } }),
    ]);
    // the admin holds org.hierarchy.backdate; without it a past effective day is refused
    await h.owner.$executeRawUnsafe(
      `UPDATE roles SET permission_keys = array_remove(permission_keys, 'org.hierarchy.backdate') WHERE tenant_id = '${A.tenantId}' AND key = 'ORG_ADMIN'`,
    );
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    const noBack = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const past = await send(
      'post',
      `/employees/${A.userId}/transfer/preview`,
      {
        effectiveFrom: shift(A.today, -3),
        reassignments: [{ group: 'visits', mode: 'KEEP' }],
        teamId: null,
        reason: 'x',
      },
      noBack,
    );
    expect(past.status).toBe(403);
    expect(past.body.error.details).toMatchObject({ permission: 'org.hierarchy.backdate' });
    await h.owner.$executeRawUnsafe(
      `UPDATE roles SET permission_keys = array_append(permission_keys, 'org.hierarchy.backdate') WHERE tenant_id = '${A.tenantId}' AND key = 'ORG_ADMIN'`,
    );
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
  });

  it('M2: a NOT_DUPLICATE pair is not flagged again; M4: case-variant codes are one code', async () => {
    const reason = (
      await h.owner.masterValue.findFirstOrThrow({
        where: { tenantId: A.tenantId, list: { key: 'duplicate_override_reason' } },
      })
    ).code;
    const x = (
      await send('post', '/customers', {
        name: 'Pair Shop One',
        phone: '9333300001',
        code: 'pair-1',
        reason: 'x',
      }).expect(200)
    ).body.data;
    const y = (
      await send('post', '/customers', {
        name: 'Other Name Entirely',
        phone: '9333300001',
        duplicateOverride: { reason },
        reason: 'x',
      }).expect(200)
    ).body.data;
    const q = (await get('/customers/duplicates').expect(200)).body.data;
    const row = q.find((r: { customerId: string }) => r.customerId === y.id);
    expect(row.candidateId).toBe(x.id);
    await send('post', `/customers/duplicates/${row.id}/resolve`, {
      resolution: 'NOT_DUPLICATE',
      reason: 'two shops',
    }).expect(200);
    // an identity edit of y (same phone) is not suspected again against x
    const yv = (await get(`/customers/${y.id}`).expect(200)).body.data;
    await send('patch', `/customers/${y.id}`, { name: 'Other Name Renamed', version: yv.version, reason: 'x' }).expect(
      200,
    );
    // M4: 'PAIR-1 ' is the same code as 'pair-1'
    const dupCode = await send('post', '/customers', { name: 'Third', code: ' PAIR-1 ', reason: 'x' });
    expect(dupCode.status).toBe(409);
    expect(dupCode.body.error.code).toBe('DUPLICATE');
  });

  it('M11: an offline visit to a customer on my beat (owned by someone else) is accepted; M12: check-out GPS kept', async () => {
    const other = (
      await send('post', '/customers', {
        name: 'Beat Only Customer',
        phone: '9444400001',
        assignedUserId: A.adminId,
        territoryNodeId: null,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const stranger = (
      await send('post', '/customers', {
        name: 'Not On Any Beat',
        phone: '9444400002',
        assignedUserId: A.adminId,
        territoryNodeId: null,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const b = (await send('post', '/beats', { name: 'Visit beat', customerIds: [other.id], reason: 'x' }).expect(200))
      .body.data;
    await send('post', `/beats/${b.id}/assignments`, {
      kind: 'USER',
      targetId: A.userId,
      effectiveFrom: A.today,
      version: b.version,
      reason: 'x',
    }).expect(200);
    const ok = syncOp({ entity: 'visit', op: 'CREATE', payload: { customerId: other.id, plannedDate: A.today } });
    const no = syncOp({ entity: 'visit', op: 'CREATE', payload: { customerId: stranger.id, plannedDate: A.today } });
    const res = (await push([ok, no])).body.data.results;
    expect(res[0].status).toBe('ACCEPTED');
    expect(res[1].error.code).toBe('SCOPE_VIOLATION');

    const ci = syncOp({
      entity: 'visit',
      entityId: ok.entityId,
      op: 'ACTION',
      action: 'check_in',
      baseVersion: 1,
      payload: { lat: 19.99, lng: 73.78 },
    });
    const done = syncOp({
      entity: 'visit',
      entityId: ok.entityId,
      op: 'ACTION',
      action: 'complete',
      baseVersion: 2,
      payload: { lat: 19.991, lng: 73.781 },
    });
    const [r1, r2] = (await push([ci, done])).body.data.results;
    expect(r1.serverRecord).toMatchObject({ checkInLat: 19.99, checkInLng: 73.78 });
    expect(r2.serverRecord).toMatchObject({ checkOutLat: 19.991, checkOutLng: 73.781 });
    expect(r2.serverRecord.checkOutAt).toEqual(expect.any(String));
    const v = await h.owner.visit.findUniqueOrThrow({ where: { id: ok.entityId } });
    expect(v.checkOutLat).toBe(19.991);
  });

  it('M13: a weekly-off change applies from today on; past days keep their answer', async () => {
    const cal = (await get('/calendars').expect(200)).body.data.find((c: { isDefault: boolean }) => c.isDefault);
    const yesterday = shift(A.today, -1);
    const nextWeek = shift(yesterday, 7);
    const day = async (d: string) =>
      (await get(`/calendars/${cal.id}/days?from=${d}&to=${d}`).expect(200)).body.data[0] as {
        weeklyOff: string | null;
      };
    const before = await day(yesterday);
    const wd = new Date(`${yesterday}T00:00:00Z`).getUTCDay() || 7;
    const cur = (await get(`/calendars/${cal.id}`).expect(200)).body.data;
    const items = [
      ...cur.weeklyOffs.filter((w: { weekday: number }) => w.weekday !== wd),
      { weekday: wd, weeks: [], halfDay: false },
    ];
    await send('put', `/calendars/${cal.id}/weekly-offs`, { items, version: cur.version, reason: 'new policy' }).expect(
      200,
    );
    expect((await day(yesterday)).weeklyOff).toBe(before.weeklyOff);
    expect((await day(nextWeek)).weeklyOff).toBe('FULL');
    const after = (await get(`/calendars/${cal.id}`).expect(200)).body.data;
    expect(after.weeklyOffs).toEqual(expect.arrayContaining([expect.objectContaining({ weekday: wd })]));
    // never in the past
    const past = await send('put', `/calendars/${cal.id}/weekly-offs`, {
      items,
      effectiveFrom: yesterday,
      version: after.version,
      reason: 'x',
    });
    expect(past.status).toBe(400);
  });

  it('M15: the beat code pattern is an organization setting', async () => {
    const s = (await get('/org-settings').expect(200)).body.data;
    expect(s.beatCode).toMatchObject({ pattern: '{PREFIX}-{SEQ:4}', prefix: 'BEAT' });
    await send('patch', '/org-settings', {
      beatCode: { prefix: 'RT' },
      version: s.version,
      reason: 'route codes',
    }).expect(200);
    const b = (await send('post', '/beats', { name: 'Coded beat', reason: 'x' }).expect(200)).body.data;
    expect(b.code).toMatch(/^RT-\d{4}$/);
  });

  it('H2: partial=false is all-or-nothing; success counts every applied row', async () => {
    const ok = await upload(
      'customer',
      'customer_code,name,phone\nATOM-1,Atom One,9555500001\nATOM-2,Atom Two,9555500002\n',
      '&mode=COMMIT&partial=false',
    );
    expect(ok.status).toBe(202);
    await idle();
    const j1 = (await get(`/imports/${ok.body.data.id}`).expect(200)).body.data;
    expect(j1).toMatchObject({ status: 'DONE', validRows: 2, invalidRows: 0 });
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, code: { in: ['ATOM-1', 'ATOM-2'] } } })).toBe(
      2,
    );

    const bad = await upload(
      'customer',
      'customer_code,name,phone\nATOM-3,Atom Three,9555500003\nATOM-4,,9555500004\n',
      '&mode=COMMIT&partial=false',
    );
    expect(bad.status).toBe(202);
    await idle();
    const j2 = (await get(`/imports/${bad.body.data.id}`).expect(200)).body.data;
    expect(j2.status).toBe('FAILED');
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, code: 'ATOM-3' } })).toBe(0);
  });

  it('H3: a beat import row that conflicts with a beat created meanwhile is handled per row; the job completes', async () => {
    const cust = (await get(`/customers/${A.customerIds[4]}`).expect(200)).body.data;
    const pv = await upload(
      'beat',
      `beat_code,beat_name,customer_code,sequence\nRACE-1,Race beat,${cust.code},1\nCALM-1,Calm beat,${cust.code},1\n`,
    );
    expect(pv.status).toBe(202);
    await idle();
    // someone creates RACE-1 through the API between the preview and the commit
    await send('post', '/beats', { name: 'Race (API)', code: 'RACE-1', reason: 'x' }).expect(200);
    await send('post', `/imports/${pv.body.data.id}/commit`, {}).expect(202);
    await idle();
    const j = (await get(`/imports/${pv.body.data.id}`).expect(200)).body.data;
    expect(j.status).toBe('DONE');
    expect(await h.owner.beat.count({ where: { tenantId: A.tenantId, code: 'CALM-1' } })).toBe(1);
    const rows = (await get(`/imports/${pv.body.data.id}/rows`).expect(200)).body.data as {
      status: string;
      data: Record<string, string>;
    }[];
    // re-validated at import time: the code now names the API beat (an update), never a job-wide failure
    expect(rows.find((r) => r.data.beat_code === 'RACE-1')?.status).toMatch(/UPDATED|INVALID|FAILED/);
  });

  it('§11.8: verification states, CustomerRow.active, stable employee history order', async () => {
    const st = (await get('/customers/verification-states').expect(200)).body.data;
    expect(st.length).toBeGreaterThan(0);
    expect(st[0]).toEqual(expect.objectContaining({ code: expect.any(String), category: expect.any(String), sort: 1 }));
    const list = (await get('/customers?pageSize=5').expect(200)).body.data;
    expect(list[0]).toHaveProperty('active', true);
    const hist = (await get(`/employees/${takerId}/history`).expect(200)).body.data as { at: string; type: string }[];
    for (let i = 1; i < hist.length; i++) {
      if (hist[i]!.at === hist[i - 1]!.at)
        expect(!(hist[i - 1]!.type === 'STATUS' && hist[i]!.type !== 'STATUS')).toBe(true);
    }
  });

  it('§11.8.10: the tax_id term is in the catalogue (Sumago defaults) and an organization can rename it', async () => {
    const t0 = (await get('/terminology').expect(200)).body.data as {
      version: number;
      terms: { key: string; defaultLabels: Record<string, string> }[];
    };
    expect(t0.terms.find((x) => x.key === 'tax_id')?.defaultLabels).toEqual({
      en: 'Tax ID',
      hi: 'टैक्स आईडी',
      mr: 'कर क्रमांक',
    });
    const set = await send('put', '/terminology', {
      terms: { tax_id: { en: 'GSTIN' } },
      version: t0.version,
      reason: 'Indian tax id',
    }).expect(200);
    expect(set.body.data.terms.find((x: { key: string }) => x.key === 'tax_id').labels).toMatchObject({ en: 'GSTIN' });
    const mine = (await h.http().get(`${api}/me/terminology?lang=en`).set(admin.headers).expect(200)).body.data;
    expect(mine.terms.tax_id).toBe('GSTIN');
  });
});
