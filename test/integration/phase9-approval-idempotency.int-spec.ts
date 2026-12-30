import { randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { leaveYearOf } from '../../src/leave/leave-rules.js';
import { act } from '../support/approvals.js';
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
const isSunday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;
const nextWorking = (d: string) => {
  let x = addDays(d, 1);
  while (isSunday(x)) x = addDays(x, 1);
  return x;
};
type Res = { status: string; serverRecord?: Record<string, unknown>; error?: { code: string } };
type Item = { id: string; entityKey: string; version: number; recordId: string };
type Pending = { entity: string; recordId: string; requestId: string };

/**
 * Exit criterion 3 of Phase 9 (Part K; TRACEABILITY (l) P9-B1): approvals are idempotent for every Phase 9 core
 * entity. Two pending requests per entity (leave_request, attendance_correction, expense_claim, task, unplanned visit,
 * customer_verification): the first is approved alone and the decision is replayed with the same operationId; the
 * second goes through one mixed `/approvals/bulk` call that is then replayed; afterwards a new decision on any of them
 * is refused (409 ALREADY_DECIDED). After the first decision each record's side effects are fingerprinted (state,
 * version, ledger / history / event / audit / outbox rows); replays and refused decisions leave every fingerprint
 * unchanged, so each side effect ran exactly once.
 */
describeDb('Phase 9 exit criterion 3 — approvals idempotent for every core entity (single, bulk, replayed)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let mgrId = '';
  const pending: Pending[] = [];

  const send = (path: string, body: object, s: WebSession | Session) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[]) =>
    (await send('/mobile/sync/push', { operations: ops }, field).expect(200)).body.data.results as Res[];
  const policy = async (patch: Record<string, Record<string, unknown>>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    const next: Record<string, unknown> = { ...pd };
    for (const [k, v] of Object.entries(patch)) next[k] = { ...(pd[k] ?? {}), ...v };
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: next as Prisma.InputJsonObject },
    });
  };
  const requestOf = async (entityKey: string, recordId: string) =>
    (
      await h.owner.approvalRequest.findFirstOrThrow({
        where: { tenantId: A.tenantId, entityKey, recordId, status: 'PENDING' },
      })
    ).id;

  /** Everything a decision writes for the record: state + version + side-effect rows. */
  const fingerprint = async (p: Pending): Promise<Record<string, unknown>> => {
    const r = p.recordId;
    const common = {
      audit: await h.owner.auditLog.count({ where: { tenantId: A.tenantId, entityId: r } }),
      outbox: await h.owner.outboxEvent.count({ where: { tenantId: A.tenantId, aggregateId: r } }),
      request: await h.owner.approvalRequest.findFirstOrThrow({
        where: { id: p.requestId },
        select: { status: true, version: true, currentStep: true },
      }),
      actions: await h.owner.approvalAction.count({ where: { requestId: p.requestId } }),
    };
    switch (p.entity) {
      case 'leave_request': {
        const lr = await h.owner.leaveRequest.findUniqueOrThrow({ where: { id: r } });
        return {
          ...common,
          status: lr.status,
          version: lr.version,
          use: await h.owner.leaveAccrual.count({ where: { requestId: r, kind: 'USE' } }),
          ledger: await h.owner.leaveAccrual.count({ where: { requestId: r } }),
          days: await h.owner.attendanceDay.count({
            where: { userId: lr.userId, source: 'LEAVE', date: lr.fromDate, deletedAt: null },
          }),
        };
      }
      case 'attendance_correction': {
        const c = await h.owner.attendanceCorrection.findUniqueOrThrow({ where: { id: r } });
        const day = await h.owner.attendanceDay.findFirst({
          where: { userId: c.userId, date: c.date, deletedAt: null },
        });
        return {
          ...common,
          status: c.status,
          version: c.version,
          day: day ? { id: day.id, version: day.version, statusCode: day.statusCode, source: day.source } : null,
          applied: day
            ? await h.owner.attendanceEvent.count({ where: { dayId: day.id, kind: 'CORRECTION_APPLIED' } })
            : 0,
        };
      }
      case 'expense_claim': {
        const c = await h.owner.expenseClaim.findUniqueOrThrow({ where: { id: r } });
        return {
          ...common,
          status: c.status,
          version: c.version,
          approved: c.approvedAmount?.toString() ?? null,
          total: c.totalAmount.toString(),
          history: await h.owner.expenseClaimHistory.count({ where: { claimId: r } }),
        };
      }
      case 'task': {
        const t = await h.owner.task.findUniqueOrThrow({ where: { id: r } });
        return {
          ...common,
          status: t.status,
          version: t.version,
          history: await h.owner.taskHistory.count({ where: { taskId: r } }),
        };
      }
      case 'visit': {
        const v = await h.owner.visit.findUniqueOrThrow({ where: { id: r } });
        return {
          ...common,
          status: v.status,
          version: v.version,
          flags: [...v.flags].sort(),
          events: await h.owner.visitEvent.count({ where: { visitId: r } }),
        };
      }
      case 'customer_verification': {
        const c = await h.owner.customer.findUniqueOrThrow({ where: { id: r } });
        return { ...common, verification: c.verificationStatus, version: c.version };
      }
      default:
        throw new Error(p.entity);
    }
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9ID');
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    // the days of the test stay in one leave year, whenever it runs (as in phase9-leave)
    const yearStartMonth = ['12', '01'].includes(A.today.slice(5, 7)) ? 7 : 1;
    await policy({ leave: { yearStartMonth } });
    const year = leaveYearOf(A.today, yearStartMonth);

    // ── leave_request ×2 (one working day each; balance 4)
    await send(
      '/admin/leave/balances/adjust',
      { userId: A.userId, typeCode: 'CASUAL', year, delta: 4, reason: 'Opening' },
      admin,
    ).expect(200);
    let d = A.today;
    for (let i = 0; i < 2; i++) {
      d = nextWorking(d);
      const r = (
        await send(
          '/mobile/leave/requests',
          { typeCode: 'CASUAL', fromDate: d, toDate: d, reason: `idem ${i}` },
          field,
        ).expect(200)
      ).body.data as { id: string; approvalRequestId: string };
      pending.push({ entity: 'leave_request', recordId: r.id, requestId: r.approvalRequestId });
    }

    // ── attendance_correction ×2 (yesterday, the day before)
    for (const back of [1, 2]) {
      const c = (
        await send(
          '/mobile/attendance/corrections',
          { date: addDays(A.today, -back), kind: 'MARK_PRESENT', reasonCode: 'NO_NETWORK' },
          field,
        ).expect(200)
      ).body.data as { id: string; approvalRequestId: string };
      pending.push({ entity: 'attendance_correction', recordId: c.id, requestId: c.approvalRequestId });
    }

    // ── expense_claim ×2 (≤ 5000: one level)
    const month0 = `${A.today.slice(0, 8)}01`;
    for (const amount of [120, 80]) {
      const draft = (
        await send(
          '/mobile/expense-claims',
          { periodFrom: month0, periodTo: addDays(month0, 27), items: [{ typeCode: 'MISC', date: A.today, amount }] },
          field,
        ).expect(200)
      ).body.data as { id: string; version: number };
      const sub = (
        await send(
          `/mobile/expense-claims/${draft.id}/transitions`,
          { action: 'submit', version: draft.version },
          field,
        ).expect(200)
      ).body.data as { approvalRequestId: string };
      pending.push({ entity: 'expense_claim', recordId: draft.id, requestId: sub.approvalRequestId });
    }

    // ── task ×2: no task rule is seeded → a rule like the correction one (reporting manager) on `submit`
    const tpl = await h.owner.approvalRule.findFirstOrThrow({
      where: { tenantId: A.tenantId, key: 'attendance_correction_manager' },
    });
    const tplV = await h.owner.approvalRuleVersion.findFirstOrThrow({
      where: { tenantId: A.tenantId, ruleKey: tpl.key, version: tpl.publishedVersion ?? 1 },
    });
    const def = { ...(tplV.definition as Record<string, unknown>), triggerActions: ['submit'] };
    const rule = await h.owner.approvalRule.create({
      data: {
        tenantId: A.tenantId,
        key: 'task_idem',
        labels: { en: 'Task submit — manager' },
        entityKey: 'task',
        status: 'ACTIVE',
        publishedVersion: 1,
        draft: def,
        draftDirty: false,
      },
    });
    await h.owner.approvalRuleVersion.create({
      data: {
        tenantId: A.tenantId,
        ruleId: rule.id,
        ruleKey: rule.key,
        version: 1,
        definition: def,
        reason: 'test',
      },
    });
    const due = new Date(Date.now() + 2 * 86_400_000).toISOString();
    for (let i = 0; i < 2; i++) {
      const t = (
        await send(
          '/admin/tasks',
          { title: `Idem ${i}`, categoryCode: 'SURVEY', dueAt: due, assignees: { userIds: [A.userId] } },
          mgr,
        ).expect(200)
      ).body.data.tasks[0] as { id: string };
      for (const [action, payload] of [
        ['accept', {}],
        ['start', {}],
        ['submit', { comment: 'Done', lat: 19.99, lng: 73.78, evidenceFileIds: [randomUUID()] }],
      ] as const) {
        const v = (await h.owner.task.findUniqueOrThrow({ where: { id: t.id } })).version;
        const [r] = await push([
          syncOp({ entity: 'task', entityId: t.id, op: 'ACTION', action, baseVersion: v, payload }),
        ]);
        expect(r!.status, `${action}: ${JSON.stringify(r!.error)}`).toBe('ACCEPTED');
      }
      pending.push({ entity: 'task', recordId: t.id, requestId: await requestOf('task', t.id) });
    }

    // ── unplanned visit ×2
    await policy({ visit: { allowUnplanned: true, unplannedNeedsApproval: true } });
    for (const ci of [2, 3]) {
      const id = randomUUID();
      const [made] = await push([
        syncOp({
          entity: 'visit',
          entityId: id,
          op: 'CREATE',
          payload: { customerId: A.customerIds[ci % A.customerIds.length], plannedDate: A.today, status: 'UNPLANNED' },
        }),
      ]);
      expect(made!.status, JSON.stringify(made!.error)).toBe('ACCEPTED');
      pending.push({ entity: 'visit', recordId: id, requestId: await requestOf('visit', id) });
    }

    // ── customer_verification ×2 (the seeded rule is switched on)
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'customer_verification_manager' },
      data: { status: 'ACTIVE' },
    });
    for (const [i, phone] of ['9911003301', '9911003302'].entries()) {
      const id = randomUUID();
      const [r] = await push([
        syncOp({
          entity: 'customer',
          op: 'CREATE',
          entityId: id,
          payload: { name: `Idem Shop ${i}`, phone, type: 'RETAILER', city: 'Nashik', lat: 19.97 + i / 50, lng: 73.76 },
        }),
      ]);
      expect(r!.status, JSON.stringify(r!.error)).toBe('ACCEPTED');
      pending.push({
        entity: 'customer_verification',
        recordId: id,
        requestId: await requestOf('customer_verification', id),
      });
    }
  });
  afterAll(async () => h?.close());

  it('setup: two pending requests per Phase 9 core entity, all in the manager inbox', async () => {
    const entities = [
      'leave_request',
      'attendance_correction',
      'expense_claim',
      'task',
      'visit',
      'customer_verification',
    ];
    for (const e of entities)
      expect(
        pending.filter((p) => p.entity === e),
        e,
      ).toHaveLength(2);
    for (const p of pending) expect(p.requestId, p.entity).toBeTruthy();
    const inbox = (await get('/approvals/inbox', mgr).expect(200)).body.data as Item[];
    for (const p of pending)
      expect(
        inbox.map((i) => i.id),
        p.entity,
      ).toContain(p.requestId);
    expect(mgrId).toBeTruthy();
    // mobile ask 2026-12-22: every core entity is named in every locale; titles carry no codes / ISO dates; the
    // subject is structured (facts)
    const full = inbox as unknown as {
      id: string;
      entityKey: string;
      title: string;
      entityLabels: Record<string, string>;
      facts: Record<string, unknown>;
    }[];
    for (const p of pending) {
      const it = full.find((i) => i.id === p.requestId)!;
      for (const l of ['en', 'hi', 'mr']) expect(it.entityLabels[l], `${it.entityKey}.${l}`).toBeTruthy();
      expect(it.title, it.entityKey).not.toMatch(/\d{4}-\d{2}-\d{2}|CASUAL/);
    }
    const leave = full.find((i) => i.entityKey === 'leave_request')!;
    expect(leave.facts).toMatchObject({ leaveTypeCode: 'CASUAL', from: expect.any(String), to: expect.any(String) });
    expect(full.find((i) => i.entityKey === 'attendance_correction')!.facts).toMatchObject({
      date: expect.any(String),
      kindCode: 'MARK_PRESENT',
      reasonCode: 'NO_NETWORK',
    });
    expect(full.find((i) => i.entityKey === 'task')!.facts).toMatchObject({ categoryCode: 'SURVEY' });
    expect(full.find((i) => i.entityKey === 'expense_claim')!.facts.number).toBeTruthy();
  });

  it('single decision + replay with the same operationId: replayed, side effects once; a new decision → 409', async () => {
    const singles = pending.filter((_, i) => i % 2 === 0);
    for (const p of singles) {
      const before = await fingerprint(p);
      const r = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.requestId } });
      const operationId = randomUUID();
      const first = await act(h, mgr, p.requestId, 'APPROVE', r.version, { operationId }).expect(201);
      expect(first.body.data, p.entity).toMatchObject({ status: 'APPROVED', replayed: false });
      const after = await fingerprint(p);
      expect(after, p.entity).not.toEqual(before);
      const again = await act(h, mgr, p.requestId, 'APPROVE', r.version, { operationId }).expect(201);
      expect(again.body.data, p.entity).toMatchObject({ status: 'APPROVED', replayed: true });
      expect(await fingerprint(p), `${p.entity} after replay`).toEqual(after);
      const cur = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.requestId } });
      const second = await act(h, mgr, p.requestId, 'REJECT', cur.version, { comment: 'second decision' }).expect(409);
      expect(second.body.error.details.reason, p.entity).toBe('ALREADY_DECIDED');
      expect(await fingerprint(p), `${p.entity} after a second decision`).toEqual(after);
    }
  });

  it('one mixed /approvals/bulk call over every entity, replayed: per-item results, side effects once; then 409', async () => {
    const bulk = pending.filter((_, i) => i % 2 === 1);
    const items = [];
    const before = new Map<string, Record<string, unknown>>();
    for (const p of bulk) {
      before.set(p.requestId, await fingerprint(p));
      const r = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: p.requestId } });
      items.push({ requestId: p.requestId, version: r.version, operationId: randomUUID() });
    }
    const res = await send('/approvals/bulk', { action: 'APPROVE', items }, mgr);
    expect(res.status).toBeLessThan(300);
    const results = res.body.data.results as { requestId: string; ok: boolean; status: string | null }[];
    expect(results).toHaveLength(bulk.length);
    for (const r of results) expect(r, r.requestId).toMatchObject({ ok: true, status: 'APPROVED' });
    const after = new Map<string, Record<string, unknown>>();
    for (const p of bulk) {
      const fp = await fingerprint(p);
      expect(fp, p.entity).not.toEqual(before.get(p.requestId));
      after.set(p.requestId, fp);
    }
    // the same bulk call again (same operationIds) answers per item without deciding twice
    const replay = await send('/approvals/bulk', { action: 'APPROVE', items }, mgr);
    expect(replay.status).toBeLessThan(300);
    for (const r of replay.body.data.results as { ok: boolean; status: string | null }[])
      expect(r).toMatchObject({ ok: true, status: 'APPROVED' });
    for (const p of bulk) expect(await fingerprint(p), `${p.entity} after bulk replay`).toEqual(after.get(p.requestId));
    // a second bulk decision with new operation ids → per-item ALREADY_DECIDED, nothing changed
    const second = await send(
      '/approvals/bulk',
      {
        action: 'REJECT',
        comment: 'second',
        items: items.map((i) => ({ ...i, operationId: randomUUID() })),
      },
      mgr,
    );
    expect(second.status).toBeLessThan(300);
    for (const r of second.body.data.results as { ok: boolean; error: { reason: string | null } | null }[])
      expect(r).toMatchObject({ ok: false, error: { reason: 'ALREADY_DECIDED' } });
    for (const p of bulk) expect(await fingerprint(p), `${p.entity} after second bulk`).toEqual(after.get(p.requestId));
  });

  it('final states: every side effect is visible exactly once', async () => {
    for (const p of pending) {
      const fp = await fingerprint(p);
      expect(fp.request, p.entity).toMatchObject({ status: 'APPROVED' });
      switch (p.entity) {
        case 'leave_request':
          expect(fp, p.entity).toMatchObject({ status: 'APPROVED', use: 1, days: 1 });
          break;
        case 'attendance_correction':
          expect(fp, p.entity).toMatchObject({ status: 'APPROVED', applied: 1 });
          break;
        case 'expense_claim':
          expect(fp, p.entity).toMatchObject({ status: 'APPROVED' });
          expect(fp.approved).toBe(fp.total);
          break;
        case 'task':
          expect(fp, p.entity).toMatchObject({ status: 'CLOSED' });
          break;
        case 'visit':
          expect(fp.flags as string[], p.entity).not.toContain('UNPLANNED_PENDING_APPROVAL');
          break;
        case 'customer_verification':
          expect(fp.verification, p.entity).not.toBe('PENDING');
          break;
      }
    }
    // leave balance: 4 − 2 used
    const bal = await h.owner.leaveBalance.findFirstOrThrow({ where: { userId: A.userId, typeCode: 'CASUAL' } });
    expect(Number(bal.used)).toBe(2);
  });
});
