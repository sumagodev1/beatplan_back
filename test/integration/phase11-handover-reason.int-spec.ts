import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { inject } from 'vitest';
import { type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, describeDb, type Harness, login, webLogin } from '../support/harness.js';

const SECRET = 'dismissed for theft';
const MANAGER = '9876543211';
type Row = Record<'items' | 'assignments' | 'history', object[]> & object[];

/** P11-C65: the reason of an exit or transfer stays with the office; a move to somebody who left is not approved. */
describeDb('Phase 11 — the reason of a hand-over, and who may still receive work', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const pullAll = async (headers: Record<string, string>) => {
    const out: string[] = [];
    for (const dataset of ['plans', 'visits', 'customers', 'beats', 'tasks'])
      out.push(
        JSON.stringify(
          (await h.http().get('/api/v1/mobile/sync/pull').query({ dataset }).set(headers).expect(200)).body,
        ),
      );
    return out.join('\n');
  };
  /** Work of the first person of every kind that keeps a history, with an ordinary move in it */
  const setUp = async (code: string) => {
    const f = await handoverFixture(h, code);
    const d = shift(f.mon, 1);
    const mine = await f.plan(f.first, 'WEEK', f.mon);
    const theirs = await f.plan(f.taker, 'WEEK', f.mon);
    await f.plan(f.taker, 'DAY', d);
    const { itemId } = await f.work(mine, f.first, d, f.customers[0]!);
    const ordinary = await h.owner.carryForwardRecord.create({
      data: {
        tenantId: f.tenantId,
        originItemId: itemId,
        fromItemId: itemId,
        toItemId: itemId,
        decision: 'CARRY_FORWARD',
        customerId: f.customers[0]!,
        originalUserId: f.first,
        originalDate: new Date(shift(d, -7)),
        newUserId: f.first,
        newDate: new Date(d),
        remark: 'Shop was closed',
        chainCount: 1,
        actorUserId: f.first,
      },
    });
    await h.owner.planItem.update({ where: { id: itemId }, data: { originItemId: itemId } });
    const beat = (
      await f.post('/beats', { name: 'North', customerIds: [f.customers[1]], reason: 'New beat' }).expect(200)
    ).body.data as { id: string; version: number };
    await f
      .post(`/beats/${beat.id}/assignments`, {
        kind: 'USER',
        targetId: f.first,
        effectiveFrom: f.A.today,
        version: beat.version,
        reason: 'Knows the area',
      })
      .expect(200);
    return { f, mine, theirs, beat: beat.id, ordinary: ordinary.id };
  };
  const leave = (f: HandoverFixture, kind: 'transfer' | 'exit') =>
    f.post(`/employees/${f.first}/${kind}`, {
      ...(kind === 'exit' ? { kind: 'EXIT' } : {}),
      reassignments: ['visits', 'customers', 'beats'].map((group) => ({ group, mode: 'REASSIGN', toUserId: f.taker })),
      reason: SECRET,
    });

  it.each(['transfer', 'exit'] as const)(
    'the reason of a(n) %s reaches neither the colleague nor the histories of the work',
    async (kind) => {
      const { f, theirs, beat } = await setUp(kind === 'exit' ? 'HOR1' : 'HOR2');
      const r = await leave(f, kind);
      expect(r.status, JSON.stringify(r.body.error)).toBe(200);
      const phone = await pullAll((await login(h, f.A.code, f.mobiles.taker)).headers);
      expect(phone).toContain('Shop was closed');
      expect(phone).not.toContain(SECRET);
      const read = async (path: string) => (await f.get(path).expect(200)).body.data as Row;
      // the plan names the hand-over by a code, never as text (an older app shows nothing)
      const plan = await read(`/plans/${theirs}`);
      expect(JSON.stringify(plan)).not.toContain(SECRET);
      const items = plan.items as { origin: { moves: object[] } | null }[];
      const moves = items.flatMap((i) => i.origin?.moves ?? []);
      expect(moves).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ action: 'CARRY_FORWARD', remark: 'Shop was closed' }),
          expect.objectContaining({ action: 'REASSIGN', remark: null, systemReason: 'HANDED_OVER' }),
        ]),
      );
      const history = await read(`/customers/${f.customers[1]}/history`);
      expect(history[0]).toMatchObject({ action: 'REASSIGNED', reason: null, systemReason: 'HANDED_OVER' });
      const c360 = await read(`/customers/${f.customers[1]}/360`);
      expect(c360.assignments[0]).toMatchObject({ userId: f.taker, reason: null, systemReason: 'HANDED_OVER' });
      const b = await read(`/beats/${beat}`);
      expect(b.history[0]).toMatchObject({ action: 'REASSIGNED', reason: null, systemReason: 'HANDED_OVER' });
      const carry = await read('/carry-forwards');
      expect(JSON.stringify([history, c360, b, carry])).not.toContain(SECRET);
      const devices = await h.owner.device.findMany({ where: { userId: f.first, status: 'REVOKED' } });
      expect(devices.every((x) => x.revokeReason === 'USER_DEACTIVATED')).toBe(true);
      // it stays where it belongs
      expect(JSON.stringify(await read(`/employees/${f.first}/history`))).toContain(SECRET);
      // nor does any notice carry it
      const [notices, events] = [
        await h.owner.notification.findMany({ where: { tenantId: f.tenantId } }),
        await h.owner.outboxEvent.findMany({ where: { tenantId: f.tenantId } }),
      ];
      expect(JSON.stringify([notices, events.map((e) => e.payload)])).not.toContain(SECRET);
      const audit = await h.owner.auditLog.findMany({
        where: { tenantId: f.tenantId, action: kind === 'exit' ? 'employee.exited' : 'employee.transferred' },
      });
      expect(audit.map((x) => x.reason)).toEqual([SECRET]);
      // the tree history shows it only to those who place people
      const tree = (await f.get('/hierarchy/trees/ORG_REPORTING/history').expect(200)).body.data;
      if (kind === 'exit') expect(JSON.stringify(tree)).toContain(SECRET);
      const manager = await webLogin(h, f.A.code, MANAGER);
      const seen = await h.http().get('/api/v1/admin/hierarchy/trees/ORG_REPORTING/history').set(manager.headers);
      expect(JSON.stringify(seen.body)).not.toContain(SECRET);
      // nor does the person's own history tell the manager why, only what happened
      const of = await h.http().get(`/api/v1/admin/employees/${f.first}/history`).set(manager.headers);
      const rows = of.body.data as { type: string; reason: string | null }[];
      expect([of.status, rows[0]?.type]).toEqual([200, kind === 'exit' ? 'EXIT' : 'TRANSFER']);
      expect(rows.every((x) => x.reason === null)).toBe(true);
    },
  );

  it('rows written before get the code by the migration; remarks of ordinary moves stay; twice changes nothing', async () => {
    const { f, beat, ordinary } = await setUp('HOR3');
    await leave(f, 'exit').expect(200);
    // as it was written before
    const o = h.owner;
    const old = { where: { tenantId: f.tenantId, reason: 'HANDED_OVER' }, data: { reason: SECRET } };
    expect((await o.customerHistory.updateMany(old)).count).toBeGreaterThan(0);
    expect((await o.customerAssignment.updateMany(old)).count).toBeGreaterThan(0);
    expect((await o.beatHistory.updateMany(old)).count).toBe(1);
    expect((await o.beatAssignment.updateMany(old)).count).toBe(1);
    const recs = { where: { tenantId: f.tenantId, remark: 'HANDED_OVER' }, data: { remark: SECRET } };
    expect((await o.carryForwardRecord.updateMany(recs)).count).toBe(1);
    // the same text in rows no exit or transfer wrote
    await o.carryForwardRecord.update({ where: { id: ordinary }, data: { remark: SECRET } });
    const typed = await o.customerHistory.create({
      data: {
        tenantId: f.tenantId,
        customerId: f.customers[2]!,
        version: 9,
        action: 'REASSIGNED',
        changes: [{ field: 'assignedUserId', from: f.third, to: f.taker }],
        reason: SECRET,
        source: 'WEB',
      },
    });
    // two actions on an exception: what the exit wrote, and the word chosen by a person for a remark of their own
    const { actorUserId } = await o.employeeTransferHistory.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    const ex = await o.exceptionEvent.create({
      data: { tenantId: f.tenantId, kind: 'PENDING', userId: f.first, date: new Date(f.mon), source: 'USER' },
    });
    for (const [i, remark] of [SECRET, 'typed by a person'].entries())
      await o.exceptionAction.create({
        data: {
          // read back in this order: two rows of the same millisecond have none
          createdAt: new Date(Date.now() + i * 1000),
          tenantId: f.tenantId,
          exceptionId: ex.id,
          action: 'CLOSE',
          reason: 'HANDED_OVER',
          remark,
          actorUserId,
        },
      });
    const sql = readFileSync('prisma/migrations/20270215700000_phase11_handover_reason/migration.sql', 'utf8');
    const c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    try {
      for (let i = 0; i < 2; i++) await c.query(sql);
    } finally {
      await c.end();
    }
    const off = await o.$queryRaw`
      SELECT c.relname FROM pg_class c LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgenabled = 'D'
       WHERE (c.relrowsecurity AND NOT c.relforcerowsecurity) OR t.oid IS NOT NULL`;
    expect(off, 'RLS is forced and every trigger is on again').toEqual([]);
    const left = { tenantId: f.tenantId, reason: SECRET };
    expect((await o.customerHistory.findMany({ where: left })).map((x) => x.id)).toEqual([typed.id]);
    expect(await o.customerAssignment.count({ where: left })).toBe(0);
    expect(await o.beatAssignment.count({ where: left })).toBe(0);
    expect((await o.beatHistory.findMany({ where: { beatId: beat } })).map((x) => x.reason).sort()).toEqual([
      'HANDED_OVER',
      'Knows the area',
      'New beat',
    ]);
    const kept = await o.carryForwardRecord.findMany({ where: { tenantId: f.tenantId, remark: SECRET } });
    expect(kept.map((x) => x.id)).toEqual([ordinary]);
    const actions = await o.exceptionAction.findMany({ where: { exceptionId: ex.id }, orderBy: { createdAt: 'asc' } });
    expect(actions.map((x) => x.remark)).toEqual([null, 'typed by a person']);
    expect(await o.employeeTransferHistory.count({ where: left })).toBe(1);
  });

  describe('a move that waits for approval', () => {
    /** A move of the first person's visit to `third` that waits for the manager; two ways to get there */
    const waiting = async (code: string, way: 'EXCEPTION' | 'WAITING') => {
      const f = await handoverFixture(h, code);
      const d = shift(f.mon, 1);
      const labels = { en: 'R', hi: 'R', mr: 'R' };
      await f
        .post('/studio/approval-rules', {
          key: 'mv',
          labels,
          entityKey: 'carry_forward',
          definition: {
            triggerActions: ['reassign', 'carry_forward'],
            steps: [{ route: { type: 'USERS', userIds: [f.A.managerId] }, mode: 'ANY', slaHours: 2 }],
          },
          reason: 't',
        })
        .expect(201);
      await f.post('/studio/approval-rules/mv/publish', { version: 1, reason: 'go' }).expect(201);
      const mine = await f.plan(f.first, 'WEEK', f.mon);
      const w = await f.work(mine, f.first, d, f.customers[0]!);
      await f.plan(f.third, 'WEEK', f.mon);
      let request: string;
      if (way === 'EXCEPTION') {
        const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id: mine } });
        await f
          .post(`/plans/${mine}/items/move`, {
            version,
            itemIds: [w.itemId],
            action: 'REASSIGN',
            userId: f.third,
            reason: 'Help',
          })
          .expect(200);
        request = (
          await h.owner.exceptionEvent.findFirstOrThrow({
            where: { tenantId: f.tenantId, approvalRequestId: { not: null } },
          })
        ).approvalRequestId!;
      } else {
        await f.handOver(f.first, f.taker).expect(200);
        const rec = await h.owner.carryForwardRecord.findFirstOrThrow({
          where: { tenantId: f.tenantId, toItemId: null, closedAt: null },
        });
        await f.post(`/carry-forwards/${rec.id}/reassign`, { userId: f.third, reason: 'Help' }).expect(200);
        request = (await h.owner.carryForwardRecord.findUniqueOrThrow({ where: { id: rec.id } })).pendingRequestId!;
      }
      const decide = async (action: string) => {
        const web = await webLogin(h, f.A.code, MANAGER);
        const { version } = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: request } });
        return h
          .http()
          .post(`/api/v1/approvals/requests/${request}/actions`)
          .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
          .send({ action, operationId: randomUUID(), version, ...(action === 'REJECT' ? { comment: 'Left' } : {}) });
      };
      return { f, w, request, decide, holder: way === 'EXCEPTION' ? f.first : f.taker };
    };
    const visitOf = async (id: string) => (await h.owner.visit.findUniqueOrThrow({ where: { id } })).userId;

    it.each([
      ['EXCEPTION', 'HOR4'],
      ['WAITING', 'HOR5'],
    ] as const)('%s: the receiver left meanwhile: refused, the work stays, it can be rejected', async (way, code) => {
      const { f, w, request, decide, holder } = await waiting(code, way);
      const body = { kind: 'EXIT', reason: 'left' };
      const p = await f.post(`/employees/${f.third}/exit/preview`, body).expect(200);
      const named = (p.body.data.warnings as { code: string; params: object }[]).filter(
        (x) => x.code === 'MOVES_WAITING_FOR_PERSON',
      );
      const date = shift(f.mon, 1);
      expect(named.map((x) => x.params)).toEqual([
        { count: 1, moves: [{ requestId: request, date, fromUserId: holder }] },
      ]);
      await f.post(`/employees/${f.third}/exit`, body).expect(200);
      const r = await decide('APPROVE');
      expect([r.status, r.body.error?.code, r.body.error?.details]).toEqual([
        409,
        'CONFLICT',
        { reason: 'RECEIVER_NOT_AVAILABLE', userId: f.third, why: 'INACTIVE' },
      ]);
      expect((await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: request } })).status).toBe('PENDING');
      expect(await visitOf(w.visitId)).toBe(holder);
      expect(await h.owner.planItem.count({ where: { userId: f.third, state: 'PLANNED', deletedAt: null } })).toBe(0);
      expect(await h.owner.carryForwardRecord.count({ where: { newUserId: f.third } })).toBe(0);
      const no = await decide('REJECT');
      expect(no.status, JSON.stringify(no.body.error)).toBe(201);
      expect(await visitOf(w.visitId)).toBe(holder);
    });

    it('the receiver is out of the range of who asked: refused; who asked has no range any more: approved', async () => {
      const { f, w, request, decide } = await waiting('HOR6', 'WAITING');
      // asked by somebody who may move only their own work
      await h.owner.approvalRequest.update({ where: { id: request }, data: { requesterUserId: f.taker } });
      const role = await h.owner.role.create({
        data: {
          tenantId: f.tenantId,
          key: 'HOR_MOVER',
          name: 'Mover',
          status: 'ACTIVE',
          dataScope: 'OWN',
          permissionKeys: ['exception.record.action'],
          calculatedChannel: 'WEB',
          confirmedChannel: 'WEB',
        },
      });
      const grant = { tenantId: f.tenantId, userId: f.taker, roleId: role.id };
      await h.owner.userRole.create({ data: grant });
      const bump = () => h.owner.tenant.update({ where: { id: f.tenantId }, data: { authzVersion: { increment: 1 } } });
      await bump();
      const r = await decide('APPROVE');
      expect([r.status, r.body.error?.details]).toEqual([
        409,
        { reason: 'RECEIVER_NOT_AVAILABLE', userId: f.third, why: 'OUT_OF_SCOPE' },
      ]);
      expect(await visitOf(w.visitId)).toBe(f.taker);
      await h.owner.userRole.deleteMany({ where: grant });
      await bump();
      const ok = await decide('APPROVE');
      expect(ok.status, JSON.stringify(ok.body.error)).toBe(201);
      expect(await visitOf(w.visitId)).toBe(f.third);
    });
  });
});
