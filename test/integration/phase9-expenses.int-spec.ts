import { randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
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
type Res = {
  status: string;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
type Item = { id: string; typeCode: string; violations: { code: string; params: Record<string, unknown> }[] } & Record<
  string,
  unknown
>;
type Claim = {
  id: string;
  number: string;
  status: string;
  version: number;
  totalAmount: number;
  approvedAmount: number | null;
  violationCount: number;
  approvalRequestId: string | null;
  items: Item[];
  actions: { action: string }[];
};

describeDb('Phase 9 module 8 — expenses and claims (§8 / §11.8)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let small: Claim;

  const send = (path: string, body: object, s: WebSession | Session, method: 'post' | 'put' | 'patch' = 'post') =>
    h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[], s: Session = field) =>
    (await send('/mobile/sync/push', { operations: ops }, s).expect(200)).body.data.results as Res[];
  let today = '';
  let month0 = '';
  let monthEnd = '';

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9E');
    B = await seedTestTenant(h, 'P9F');
    today = A.today;
    month0 = `${today.slice(0, 8)}01`;
    monthEnd = addDays(`${addDays(month0, 31).slice(0, 8)}01`, -1);
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    // GPS summary of today: 42.5 km
    await h.owner.locationDailySummary.create({
      data: { tenantId: A.tenantId, userId: A.userId, date: new Date(`${today}T00:00:00Z`), distanceKm: 42.5 },
    });
  });
  afterAll(async () => h?.close());

  it('policies: create / validate / version / deactivate; my policy; GPS distance suggestion', async () => {
    const ta = (
      await send(
        '/admin/expense-policies',
        {
          code: 'TA_ALL',
          name: 'TA everyone',
          typeCode: 'TA_DA',
          period: 'PER_DAY',
          capAmount: 300,
          ratePerKm: 4,
          distanceTolerancePct: 10,
          effectiveFrom: month0,
        },
        admin,
      ).expect(200)
    ).body.data;
    expect(ta).toMatchObject({ code: 'TA_ALL', capAmount: 300, active: true, version: 1 });
    await send('/admin/expense-policies', { ...ta, id: undefined, code: 'X', typeCode: 'NOPE' }, admin).expect(400);
    await send(
      '/admin/expense-policies',
      { code: 'TA_ALL', name: 'dup', typeCode: 'TA_DA', period: 'PER_DAY', effectiveFrom: month0 },
      admin,
    ).expect(400);
    await send(
      '/admin/expense-policies',
      {
        code: 'LODGE',
        name: 'Lodging',
        typeCode: 'LODGING',
        period: 'PER_ITEM',
        capAmount: 1500,
        effectiveFrom: month0,
      },
      admin,
    ).expect(200);
    const tmp = (
      await send(
        '/admin/expense-policies',
        { code: 'TMP', name: 'tmp', typeCode: 'MISC', period: 'PER_MONTH', capAmount: 1, effectiveFrom: month0 },
        admin,
      ).expect(200)
    ).body.data;
    const up = (
      await send(`/admin/expense-policies/${tmp.id}`, { version: 1, capAmount: 2000 }, admin, 'patch').expect(200)
    ).body.data;
    expect(up).toMatchObject({ capAmount: 2000, version: 2 });
    await send(`/admin/expense-policies/${tmp.id}/deactivate`, { version: 1 }, admin).expect(409);
    expect(
      (await send(`/admin/expense-policies/${tmp.id}/deactivate`, { version: 2 }, admin).expect(200)).body.data.active,
    ).toBe(false);
    expect(await h.owner.expensePolicyVersion.count({ where: { policyId: tmp.id } })).toBe(3);
    // web ask: activate again (versioned + audited); mgr refused
    await send(`/admin/expense-policies/${tmp.id}/activate`, { version: 3 }, mgr).expect(403);
    const on = (await send(`/admin/expense-policies/${tmp.id}/activate`, { version: 3 }, admin).expect(200)).body.data;
    expect(on).toMatchObject({ active: true, version: 4 });
    expect(await h.owner.auditLog.count({ where: { entityId: tmp.id, action: 'expense_policy.activated' } })).toBe(1);
    await send(`/admin/expense-policies/${tmp.id}/deactivate`, { version: 4 }, admin).expect(200);
    // the field user may not manage policies
    await send('/admin/expense-policies', { code: 'Z' }, mgr).expect(403);
    // phone: my policy + distance
    const mine = (await get(`/mobile/expenses/policy?date=${today}`, field).expect(200)).body.data;
    expect(mine.types.find((t: { typeCode: string }) => t.typeCode === 'TA_DA')).toMatchObject({
      policyCode: 'TA_ALL',
      capAmount: 300,
      ratePerKm: 4,
      distanceBased: true,
    });
    expect(mine.types.find((t: { typeCode: string }) => t.typeCode === 'MISC')).toMatchObject({ policyId: null });
    const dist = (await get(`/mobile/expenses/distance?date=${today}`, field).expect(200)).body.data;
    expect(dist).toMatchObject({ distanceKm: 42.5, source: 'SUMMARY', ratePerKm: 4, suggestedAmount: 170 });
  });

  it('phone draft: number, items, auto distance, violations flagged; edit replaces items; submit → engine', async () => {
    const draft = (
      await send(
        '/mobile/expense-claims',
        {
          title: 'Week 1',
          periodFrom: month0,
          periodTo: monthEnd,
          items: [
            { typeCode: 'TA_DA', date: today, amount: 170, distanceKm: 60 },
            { typeCode: 'LODGING', date: today, amount: 1800 },
          ],
        },
        field,
      ).expect(200)
    ).body.data as Claim;
    expect(draft.number).toMatch(/^CLM-\d{4}-\d{5}$/);
    expect(draft).toMatchObject({ status: 'DRAFT', totalAmount: 1970 });
    const ta = draft.items.find((i) => i.typeCode === 'TA_DA')!;
    expect(ta).toMatchObject({ autoDistanceKm: 42.5, ratePerKm: 4 });
    expect(ta.violations.map((v) => v.code)).toEqual(['DISTANCE_MISMATCH']);
    const lodge = draft.items.find((i) => i.typeCode === 'LODGING')!;
    expect(lodge.violations.map((v) => v.code).sort()).toEqual(['NO_RECEIPT', 'OVER_CAP']);
    expect(draft.violationCount).toBe(3);
    expect(draft.actions.map((a) => a.action).sort()).toEqual(['submit', 'withdraw']);
    // edit: keep the TA item (fixed distance), drop lodging, add MISC
    const edited = (
      await send(
        `/mobile/expense-claims/${draft.id}`,
        {
          version: draft.version,
          periodFrom: month0,
          periodTo: monthEnd,
          items: [
            { id: ta.id, typeCode: 'TA_DA', date: today, amount: 170, distanceKm: 42.5 },
            { typeCode: 'MISC', date: today, amount: 50 },
          ],
        },
        field,
        'put',
      ).expect(200)
    ).body.data as Claim;
    expect(edited.items.map((i) => i.id)).toContain(ta.id);
    expect(edited).toMatchObject({ totalAmount: 220, violationCount: 1 }); // MISC: POLICY_MISSING
    await send(
      `/mobile/expense-claims/${draft.id}`,
      { version: draft.version, periodFrom: month0, periodTo: month0, items: [] },
      field,
      'put',
    ).expect(409);
    // submit → engine request (≤ 5000: one level, the reporting manager)
    small = (
      await send(
        `/mobile/expense-claims/${draft.id}/transitions`,
        { action: 'submit', version: edited.version },
        field,
      ).expect(200)
    ).body.data as Claim;
    expect(small.status).toBe('SUBMITTED');
    expect(small.approvalRequestId).toBeTruthy();
    // a decision on the web is refused while the engine request waits
    const d = (await get(`/admin/expense-claims/${small.id}`, mgr).expect(200)).body.data;
    expect(d.actions).toEqual([]);
    const busy = await send(
      `/admin/expense-claims/${small.id}/transitions`,
      { action: 'approve', version: d.version },
      mgr,
    ).expect(409);
    expect(busy.body.error.details.reason).toBe('APPROVAL_PENDING');
    // drafts of other people are private; the claim is listed for the manager
    const list = (await get('/admin/expense-claims?violation=ANY', mgr).expect(200)).body.data as { id: string }[];
    expect(list.map((c) => c.id)).toContain(small.id);
  });

  it('inbox APPROVE with item adjustments → APPROVED with approved amounts; mark paid; export', async () => {
    const inbox = (await get('/approvals/inbox', mgr).expect(200)).body.data as {
      id: string;
      entityKey: string;
      version: number;
      amount: unknown;
      period: unknown;
      subject: unknown;
    }[];
    const it = inbox.find((i) => i.id === small.approvalRequestId)!;
    expect(it.entityKey).toBe('expense_claim');
    // §9 inbox row: amount, period, whose claim
    expect(it).toMatchObject({
      amount: { value: small.totalAmount, currency: expect.any(String) as string },
      period: { start: expect.any(String) as string },
      subject: { id: A.userId },
    });
    const misc = small.items.find((i) => i.typeCode === 'MISC')!;
    await send(
      `/approvals/requests/${it.id}/actions`,
      {
        action: 'APPROVE',
        version: it.version,
        operationId: randomUUID(),
        itemAdjustments: [{ itemId: misc.id, approvedAmount: 999 }],
      },
      mgr,
    ).expect(400);
    await send(
      `/approvals/requests/${it.id}/actions`,
      {
        action: 'APPROVE',
        version: it.version,
        operationId: randomUUID(),
        itemAdjustments: [{ itemId: misc.id, approvedAmount: 30, comment: 'Max 30' }],
      },
      mgr,
    ).expect(201);
    let d = (await get(`/admin/expense-claims/${small.id}`, admin).expect(200)).body.data;
    expect(d).toMatchObject({ status: 'APPROVED', approvedAmount: 200 });
    expect(d.items.find((i: Item) => i.id === misc.id)).toMatchObject({ approvedAmount: 30, comment: 'Max 30' });
    expect(d.history.map((x: { kind: string }) => x.kind)).toEqual(
      expect.arrayContaining(['CREATED', 'SAVED', 'TRANSITION', 'ADJUSTED']),
    );
    // the manager cannot mark paid (no exp.claim.export); the admin can
    await send(
      `/admin/expense-claims/${small.id}/transitions`,
      { action: 'mark_paid', version: d.version },
      mgr,
    ).expect(403);
    const exp = (
      await send(
        '/admin/expense-exports',
        { from: month0, to: addDays(month0, 40), profile: 'ACCOUNTING', markExported: true },
        admin,
      ).expect(200)
    ).body.data;
    expect(exp).toMatchObject({ claimCount: 1, rowCount: 2, markExported: true, profile: 'ACCOUNTING' });
    expect((await get('/admin/expense-exports', admin).expect(200)).body.data[0].id).toBe(exp.id);
    await send('/admin/expense-exports', { from: month0, to: today, profile: 'NOPE' }, admin).expect(400);
    d = (await get(`/admin/expense-claims/${small.id}`, admin).expect(200)).body.data;
    expect(d.exportedAt).toBeTruthy();
    d = (
      await send(
        `/admin/expense-claims/${small.id}/transitions`,
        { action: 'mark_paid', version: d.version },
        admin,
      ).expect(200)
    ).body.data;
    expect(d.status).toBe('PAID');
    const states = (await get('/admin/expense-claims/states', admin).expect(200)).body.data as { code: string }[];
    expect(states.map((s) => s.code)).toEqual(['DRAFT', 'SUBMITTED', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED']);
  });

  it('offline sync: create, update, submit above 5000 (two levels), withdraw; pull dataset expenses; day summary', async () => {
    const id = randomUUID();
    const [c] = await push([
      syncOp({
        entity: 'expense_claim',
        entityId: id,
        op: 'CREATE',
        payload: {
          periodFrom: month0,
          periodTo: monthEnd,
          items: [{ typeCode: 'MISC', date: today, amount: 6000 }],
        },
      }),
    ]);
    expect(c!.status).toBe('ACCEPTED');
    // replay of the same CREATE id → DUPLICATE
    const [dup] = await push([
      syncOp({
        entity: 'expense_claim',
        entityId: id,
        op: 'CREATE',
        payload: { periodFrom: month0, periodTo: month0, items: [] },
      }),
    ]);
    expect(dup!.error!.code).toBe('DUPLICATE');
    const sum = (await get(`/mobile/attendance/day-summary?date=${today}`, field).expect(200)).body.data;
    expect(sum).toMatchObject({ distanceKm: 42.5, draftExpenseAmount: 6000 });
    const v1 = (await h.owner.expenseClaim.findUniqueOrThrow({ where: { id } })).version;
    const [sub] = await push([
      syncOp({ entity: 'expense_claim', entityId: id, op: 'ACTION', action: 'submit', baseVersion: v1, payload: {} }),
    ]);
    expect(sub!.serverRecord).toMatchObject({ status: 'SUBMITTED', totalAmount: 6000 });
    const claim = await h.owner.expenseClaim.findUniqueOrThrow({ where: { id } });
    const req = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: claim.approvalRequestId! } });
    expect(req.stepCount).toBe(2);
    // withdraw while pending → back to DRAFT, request cancelled
    const [w] = await push([
      syncOp({
        entity: 'expense_claim',
        entityId: id,
        op: 'ACTION',
        action: 'withdraw',
        baseVersion: claim.version,
        payload: {},
      }),
    ]);
    expect(w!.serverRecord).toMatchObject({ status: 'DRAFT' });
    expect((await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe('CANCELLED');
    // a decision action from the phone is refused
    const [bad] = await push([
      syncOp({
        entity: 'expense_claim',
        entityId: id,
        op: 'ACTION',
        action: 'approve',
        baseVersion: claim.version + 1,
        payload: {},
      }),
    ]);
    expect(bad!.status).toBe('REJECTED');
    const pull = (await get('/mobile/sync/pull?dataset=expenses', field).expect(200)).body.data;
    const ids = (pull.changes as { id: string }[]).map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining([id, small.id]));
  });

  it('isolation, channel, module off, scope', async () => {
    await get(`/admin/expense-claims/${small.id}`, adminB).expect(404);
    expect((await get('/admin/expense-claims', adminB).expect(200)).body.data).toEqual([]);
    await get('/admin/expense-claims', field).expect(403);
    await get(`/mobile/expense-claims/${small.id}`, await login(h, B.code)).expect(404);
    await h.owner.tenantEntitlementOverride.upsert({
      where: { tenantId_featureKey: { tenantId: B.tenantId, featureKey: 'expenses' } },
      create: { tenantId: B.tenantId, featureKey: 'expenses', enabled: false, reason: 'test' },
      update: { enabled: false },
    });
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const b = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    expect((await get('/admin/expense-claims', b).expect(403)).body.error.code).toBe('MODULE_NOT_ENABLED');
  });

  it('review fixes: approve above claimed needs the policy (UI M5), actions carry allowsItemAdjustments, export once (M1), concurrent mark_paid (H4)', async () => {
    const draft = (
      await send(
        '/mobile/expense-claims',
        { periodFrom: month0, periodTo: monthEnd, items: [{ typeCode: 'MISC', date: today, amount: 100 }] },
        field,
      ).expect(200)
    ).body.data as Claim;
    const sub = (
      await send(
        `/mobile/expense-claims/${draft.id}/transitions`,
        { action: 'submit', version: draft.version },
        field,
      ).expect(200)
    ).body.data as Claim;
    const inbox = (await get('/approvals/inbox', mgr).expect(200)).body.data as { id: string; version: number }[];
    const req = inbox.find((i) => i.id === sub.approvalRequestId)!;
    const approve = (amount: number) =>
      send(
        `/approvals/requests/${req.id}/actions`,
        {
          action: 'APPROVE',
          version: req.version,
          operationId: randomUUID(),
          itemAdjustments: [{ itemId: sub.items[0]!.id, approvedAmount: amount }],
        },
        mgr,
      );
    const over = await approve(150).expect(400);
    expect(JSON.stringify(over.body.error)).toContain('MAX');
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...pd, expense: { ...(pd.expense ?? {}), approveAboveClaimed: true } } },
    });
    await approve(150).expect(201);
    let d = (await get(`/admin/expense-claims/${draft.id}`, admin).expect(200)).body.data as Claim & {
      actions: { action: string; allowsItemAdjustments: boolean }[];
    };
    expect(d).toMatchObject({ status: 'APPROVED', approvedAmount: 150 });
    expect(d.actions.find((a) => a.action === 'mark_paid')).toMatchObject({ allowsItemAdjustments: false });
    for (const a of d.actions) expect(typeof a.allowsItemAdjustments).toBe('boolean');
    // M1: a claim is exported once; a second export leaves it out unless includeExported
    const exp = (body: object) =>
      send('/admin/expense-exports', { from: month0, to: addDays(month0, 40), profile: 'ACCOUNTING', ...body }, admin);
    expect((await exp({ markExported: true }).expect(200)).body.data.claimCount).toBe(1);
    const first = (await h.owner.expenseClaim.findUniqueOrThrow({ where: { id: draft.id } })).exportedAt;
    expect(first).toBeTruthy();
    expect((await exp({ markExported: true }).expect(200)).body.data.claimCount).toBe(0);
    expect((await exp({ markExported: true, includeExported: true }).expect(200)).body.data.claimCount).toBe(1);
    expect((await h.owner.expenseClaim.findUniqueOrThrow({ where: { id: draft.id } })).exportedAt).toEqual(first);
    // H4: two mark_paid with the same version at once → exactly one wins
    d = (await get(`/admin/expense-claims/${draft.id}`, admin).expect(200)).body.data;
    const both = await Promise.all(
      [0, 1].map(() =>
        send(`/admin/expense-claims/${draft.id}/transitions`, { action: 'mark_paid', version: d.version }, admin),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await h.owner.expenseClaimHistory.count({ where: { claimId: draft.id, toState: 'PAID' } })).toBe(1);
  });
});
