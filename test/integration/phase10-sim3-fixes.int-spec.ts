import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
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
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * PHASE10_CONTRACT §11.12 — server causes found by simulator round 3 (PHASE10_TEST_REPORT2.md part 3): S1 a visit's form
 * submission keeps the visit's customer (named in the lists; opens no access), W1 the version of a readable submission
 * of a deactivated form, one decision notice per leave / claim decision (also with an edited or switched-off text), the
 * correction notice opens the corrected day, the claim's decision reason on the phone.
 */
const api = '/api/v1';
const L = (en: string) => ({ en });
const MGR = '9876543211';
type Res = { status: string; serverRecord?: Record<string, unknown>; error?: { code: string } };
type Note = { id: string; templateKey: string; body: string; link: unknown; data: unknown };

describeDb('Phase 10 — simulator round 3 server fixes', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let dispatcher: OutboxDispatcher;
  let mgrId = '';
  let mgrRoles: Awaited<ReturnType<Harness['owner']['userRole']['findMany']>> = [];
  const AT = { lat: 19.9975, lng: 73.7898 };

  const send = (path: string, body: object, s: WebSession | Session, method: 'post' | 'put' | 'patch' = 'post') =>
    h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[], s: Session = field) =>
    (await send('/mobile/sync/push', { operations: ops }, s).expect(200)).body.data.results as Res[];
  const act = async (id: string, action: string, payload: Record<string, unknown>) => {
    const v = (await h.owner.visit.findUniqueOrThrow({ where: { id } })).version;
    return (await push([syncOp({ entity: 'visit', entityId: id, op: 'ACTION', action, baseVersion: v, payload })]))[0]!;
  };
  /** The manager's web session with exactly `permissionKeys` (data scope `scope`). */
  const mgrAs = async (permissionKeys: string[], scope: 'ORG' | 'OWN' = 'ORG'): Promise<WebSession> => {
    const role = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: `S3_${randomUUID().slice(0, 8).toUpperCase()}`,
        name: 'Round 3 test role',
        permissionKeys,
        status: 'ACTIVE',
        dataScope: scope,
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    await h.owner.userRole.deleteMany({ where: { tenantId: A.tenantId, userId: mgrId } });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: mgrId, roleId: role.id } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    return webOtpLogin(h, A.code, MGR);
  };
  /** The requester's notifications created by `fn` (after a dispatcher drain) among `keys`. */
  const noticesOf = async (keys: string[], fn: () => Promise<unknown>): Promise<Note[]> => {
    const before = new Set(
      (
        await h.owner.notification.findMany({ where: { tenantId: A.tenantId, userId: A.userId }, select: { id: true } })
      ).map((n) => n.id),
    );
    await fn();
    await dispatcher.drain(new Date(), { tenantId: A.tenantId });
    const all = await h.owner.notification.findMany({
      where: { tenantId: A.tenantId, userId: A.userId, templateKey: { in: keys } },
    });
    return all.filter((n) => !before.has(n.id));
  };
  const inboxItem = async (requestId: string) => {
    const inbox = (await get('/approvals/inbox', mgr).expect(200)).body.data as { id: string; version: number }[];
    const it = inbox.find((i) => i.id === requestId);
    expect(it, 'approval request in the manager inbox').toBeDefined();
    return it!;
  };
  const decide = async (requestId: string, action: 'APPROVE' | 'REJECT' | 'RETURN', comment?: string) => {
    const it = await inboxItem(requestId);
    const r = await send(
      `/approvals/requests/${requestId}/actions`,
      { action, version: it.version, operationId: randomUUID(), ...(comment ? { comment } : {}) },
      mgr,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  };
  let leaveDay = '';
  /** A pending UNPAID leave request of the field user on the next free working day (routed by the engine). */
  const applyLeave = async () => {
    for (let i = 0; i < 40; i++) {
      leaveDay = addDays(leaveDay, 1);
      const r = await send(
        '/mobile/leave/requests',
        { typeCode: 'UNPAID', fromDate: leaveDay, toDate: leaveDay, reason: 'Family' },
        field,
      );
      if (r.status === 200) {
        expect(r.body.data.approvalRequestId).toBeTruthy();
        return r.body.data as { id: string; approvalRequestId: string };
      }
    }
    throw new Error('no free working day for a leave request');
  };
  const month0 = () => `${A.today.slice(0, 8)}01`;
  const submitClaim = async () => {
    const draft = (
      await send(
        '/mobile/expense-claims',
        {
          periodFrom: month0(),
          periodTo: addDays(month0(), 27),
          items: [{ typeCode: 'MISC', date: A.today, amount: 80 }],
        },
        field,
      ).expect((r) => expect(r.status, JSON.stringify(r.body)).toBe(200))
    ).body.data as { id: string; version: number; number: string };
    const sub = (
      await send(
        `/mobile/expense-claims/${draft.id}/transitions`,
        { action: 'submit', version: draft.version },
        field,
      ).expect(200)
    ).body.data as { id: string; number: string; approvalRequestId: string };
    expect(sub.approvalRequestId).toBeTruthy();
    return sub;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'SR3');
    B = await seedTestTenant(h, 'SR4');
    leaveDay = addDays(A.today, 3);
    // the field user may also fill standalone forms (their own submissions list on the phone)
    const role = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'S3_FORM_FILLER',
        name: 'Form filler',
        permissionKeys: ['form.submission.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.userId, roleId: role.id } });
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, MGR);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: MGR } })).id;
    mgrRoles = await h.owner.userRole.findMany({ where: { tenantId: A.tenantId, userId: mgrId } });
    dispatcher = h.app.get(OutboxDispatcher);
    await send(
      '/admin/studio/forms',
      {
        key: 'r3_visit_form',
        labels: L('Shop check'),
        purpose: 'visit',
        schema: { schemaVersion: 1, fields: [{ key: 'stock', type: 'text', labels: L('Stock') }] },
        reason: 'test',
      },
      admin,
    ).expect(201);
    await send('/admin/studio/forms/r3_visit_form/publish', { version: 1, reason: 'go' }, admin).expect(201);
  });
  afterAll(async () => h?.close());

  describe('S1 + W1 — a visit form submission', () => {
    let visitId = '';
    let customerId = '';
    let customerName = '';
    let submissionId = '';

    it('S1: stored with the visit’s customer, named in the admin list, the detail and my submissions', async () => {
      visitId = A.visitIds[0]!;
      const v = await h.owner.visit.findUniqueOrThrow({ where: { id: visitId } });
      customerId = v.customerId;
      customerName = (await h.owner.customer.findUniqueOrThrow({ where: { id: customerId } })).name;
      expect((await act(visitId, 'check_in', AT)).status).toBe('ACCEPTED');
      const done = await act(visitId, 'complete', {
        ...AT,
        form: { formKey: 'r3_visit_form', formVersion: 1, values: { stock: 'full' } },
      });
      expect(done.status, JSON.stringify(done)).toBe('ACCEPTED');
      const s = await h.owner.formSubmission.findFirstOrThrow({
        where: { tenantId: A.tenantId, formKey: 'r3_visit_form', recordId: visitId },
      });
      submissionId = s.id;
      // before the fix: customer_id NULL
      expect(s.customerId).toBe(customerId);
      const list = (await get('/forms/r3_visit_form/submissions', admin).expect(200)).body.data as Record<
        string,
        unknown
      >[];
      expect(list.find((r) => r.id === submissionId)).toMatchObject({ customerId, customerName });
      // the customer filter finds it now
      const byCustomer = (await get(`/forms/r3_visit_form/submissions?customerId=${customerId}`, admin).expect(200))
        .body.data as { id: string }[];
      expect(byCustomer.map((r) => r.id)).toContain(submissionId);
      expect((await get(`/forms/submissions/${submissionId}`, admin).expect(200)).body.data).toMatchObject({
        customerId,
        customerName,
      });
      const mine = (await get('/mobile/forms/submissions', field).expect(200)).body.data.data as Record<
        string,
        unknown
      >[];
      expect(mine.find((r) => r.id === submissionId)).toMatchObject({ customerId, customerName });
    });

    it('S1: the backfill fills an older visit submission without a customer, and only those', async () => {
      await h.owner.formSubmission.update({ where: { id: submissionId }, data: { customerId: null } });
      const sql = readFileSync(
        new URL('../../prisma/migrations/20270206800000_phase10_sim3_fixes/migration.sql', import.meta.url),
        'utf8',
      );
      const update = /UPDATE "form_submissions"[\s\S]*?;/.exec(sql)![0];
      expect(await h.owner.$executeRawUnsafe(update)).toBeGreaterThanOrEqual(1);
      expect((await h.owner.formSubmission.findUniqueOrThrow({ where: { id: submissionId } })).customerId).toBe(
        customerId,
      );
      // repeatable: a second run changes nothing
      expect(await h.owner.$executeRawUnsafe(update)).toBe(0);
    });

    it('S1: the customer link opens no access — a viewer in OWN scope, a customer reader and another organization', async () => {
      // form.submission.view in OWN scope + every customer: the field user's submission stays hidden, also by customer
      const own = await mgrAs(['form.submission.view', 'customer.record.view'], 'OWN');
      const l = (await get(`/forms/r3_visit_form/submissions?customerId=${customerId}`, own).expect(200)).body.data as {
        id: string;
      }[];
      expect(l.map((r) => r.id)).not.toContain(submissionId);
      await get(`/forms/submissions/${submissionId}`, own).expect(404);
      // customer.record.view alone: no submissions at all
      const cust = await mgrAs(['customer.record.view']);
      await get(`/forms/r3_visit_form/submissions?customerId=${customerId}`, cust).expect(403);
      await get(`/forms/submissions/${submissionId}`, cust).expect(403);
      // the customer's timeline shows no submission (unchanged)
      const tl = await get(`/customers/${customerId}/timeline?limit=100`, cust);
      expect(JSON.stringify(tl.body)).not.toContain(submissionId);
      // another organization
      await get(`/forms/submissions/${submissionId}`, adminB).expect(404);
      const lb = await get(`/forms/r3_visit_form/submissions?customerId=${customerId}`, adminB);
      expect(JSON.stringify(lb.body)).not.toContain(submissionId);
    });

    it('W1: a deactivated form — whoever reads the submission reads its version; nothing new is accepted', async () => {
      const f = (await get('/admin/studio/forms/r3_visit_form', admin).expect(200)).body.data;
      await send(
        '/admin/studio/forms/r3_visit_form/deactivate',
        { version: f.version, reason: 'retired' },
        admin,
      ).expect(201);
      // the admin (form.submission.view, organization) — 404 before the fix
      const v1 = (await get('/forms/r3_visit_form/published?version=1', admin).expect(200)).body.data;
      expect(v1).toMatchObject({ key: 'r3_visit_form', version: 1 });
      expect(v1.schema.fields.map((x: { key: string }) => x.key)).toEqual(['stock']);
      // the phone of the person who made it (work form route)
      const w = (await get('/mobile/work-forms/r3_visit_form?version=1', field).expect(200)).body.data;
      expect(w.version).toBe(1);
      // the current form (no version) stays withdrawn; a version without a readable submission too
      const cur = await get('/forms/r3_visit_form/published', admin).expect(404);
      expect(cur.body.error.details).toMatchObject({ reason: 'FORM_WITHDRAWN' });
      await get('/mobile/work-forms/r3_visit_form', field).expect(404);
      await get('/forms/r3_visit_form/published?version=2', admin).expect(404);
      // a viewer who cannot read the submission (OWN scope), another organization
      const own = await mgrAs(['form.submission.view'], 'OWN');
      await get('/forms/r3_visit_form/published?version=1', own).expect(404);
      await get('/forms/r3_visit_form/published?version=1', adminB).expect(404);
      // new submissions stay impossible: standalone and through a visit
      await send(
        '/forms/r3_visit_form/submissions',
        { operationId: randomUUID(), values: { stock: 'x' } },
        admin,
      ).expect(404);
      const v2 = A.visitIds[1]!;
      expect((await act(v2, 'check_in', AT)).status).toBe('ACCEPTED');
      const r = await act(v2, 'complete', {
        ...AT,
        form: { formKey: 'r3_visit_form', formVersion: 1, values: { stock: 'x' } },
      });
      expect(r.status).not.toBe('ACCEPTED');
      expect(
        await h.owner.formSubmission.count({ where: { tenantId: A.tenantId, formKey: 'r3_visit_form', recordId: v2 } }),
      ).toBe(0);
    });
  });

  describe('one decision notice per leave / claim decision', () => {
    // the manager's own roles back (the S1 / W1 cases gave them test roles)
    beforeAll(async () => {
      await h.owner.userRole.deleteMany({ where: { tenantId: A.tenantId, userId: mgrId } });
      await h.owner.userRole.createMany({ data: mgrRoles });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
      mgr = await webLogin(h, A.code, MGR);
    });
    const KEYS = ['leave.decided', 'approval.decided', 'expense.decided', 'expense.returned'];

    it('leave rejected with a reason: only leave.decided — type, day, decision, reason, own link; the phone shows the reason', async () => {
      const lr = await applyLeave();
      const got = await noticesOf(KEYS, () => decide(lr.approvalRequestId, 'REJECT', 'Stock audit that day'));
      // before the fix: leave.decided AND approval.decided
      expect(got.map((n) => n.templateKey)).toEqual(['leave.decided']);
      const [y, m, d] = leaveDay.split('-');
      expect(got[0]!.body).toContain('Stock audit that day');
      expect(got[0]!.body).toContain(`${d}/${m}/${y}`);
      expect(got[0]!.body).toMatch(/Rejected/);
      expect(got[0]!.link).toEqual({ route: 'leave', params: { id: lr.id } });
      const mine = (await get('/mobile/leave', field).expect(200)).body.data.requests as Record<string, unknown>[];
      expect(mine.find((r) => r.id === lr.id)).toMatchObject({
        status: 'REJECTED',
        decisionComment: 'Stock audit that day',
        decidedByName: expect.any(String),
      });
    });

    it('an organization that edited the leave text gets exactly one — its own text', async () => {
      await send(
        '/admin/notifications/templates/leave.decided/IN_APP/en',
        { subject: 'Leave answer', body: 'Answer for {{period}}: {{status}}' },
        admin,
        'put',
      ).expect(200);
      const lr = await applyLeave();
      const got = await noticesOf(KEYS, () => decide(lr.approvalRequestId, 'APPROVE'));
      expect(got.map((n) => n.templateKey)).toEqual(['leave.decided']);
      expect(got[0]!.body).toMatch(/^Answer for /);
    });

    it('an organization that switched the leave event off gets exactly one — approval.decided with the reason', async () => {
      const ev = (await get('/admin/notifications/events', admin).expect(200)).body.data as {
        eventCode: string;
        version: number;
        templateKeys: string[];
      }[];
      const leaveEv = ev.find((e) => e.templateKeys.includes('leave.decided'))!;
      await send(
        `/admin/notifications/events/${leaveEv.eventCode}`,
        { version: leaveEv.version, enabled: false },
        admin,
        'patch',
      ).expect(200);
      try {
        const lr = await applyLeave();
        const got = await noticesOf(KEYS, () => decide(lr.approvalRequestId, 'REJECT', 'Team short'));
        expect(got.map((n) => n.templateKey)).toEqual(['approval.decided']);
        expect(got[0]!.body).toContain('Team short');
        expect(got[0]!.link).toEqual({ route: 'leave', params: { id: lr.id, requestId: lr.approvalRequestId } });
      } finally {
        const now = (await get('/admin/notifications/events', admin).expect(200)).body.data.find(
          (e: { eventCode: string }) => e.eventCode === leaveEv.eventCode,
        );
        await send(
          `/admin/notifications/events/${leaveEv.eventCode}`,
          { version: now.version, enabled: true },
          admin,
          'patch',
        ).expect(200);
      }
    });

    it('claim rejected with a reason: only expense.decided — number, days, decision, reason; list and detail carry the reason', async () => {
      const c = await submitClaim();
      const got = await noticesOf(KEYS, () => decide(c.approvalRequestId, 'REJECT', 'Receipt is unreadable'));
      expect(got.map((n) => n.templateKey)).toEqual(['expense.decided']);
      expect(got[0]!.body).toContain(c.number);
      expect(got[0]!.body).toContain('Receipt is unreadable');
      const [y, m] = month0().split('-');
      expect(got[0]!.body).toContain(`01/${m}/${y}`);
      expect(got[0]!.link).toEqual({ route: 'expenses', params: { id: c.id } });
      const row = (
        (await get('/mobile/expense-claims', field).expect(200)).body.data as Record<string, unknown>[]
      ).find((r) => r.id === c.id);
      expect(row).toMatchObject({ decisionComment: 'Receipt is unreadable', decidedByName: expect.any(String) });
      expect((await get(`/mobile/expense-claims/${c.id}`, field).expect(200)).body.data).toMatchObject({
        decisionComment: 'Receipt is unreadable',
      });
      expect((await get(`/admin/expense-claims/${c.id}`, admin).expect(200)).body.data).toMatchObject({
        decisionComment: 'Receipt is unreadable',
      });
    });

    it('claim returned: only expense.returned; a claim never decided has no reason', async () => {
      const c = await submitClaim();
      const got = await noticesOf(KEYS, () => decide(c.approvalRequestId, 'RETURN', 'Add the hotel bill'));
      expect(got.map((n) => n.templateKey)).toEqual(['expense.returned']);
      expect(got[0]!.body).toContain('Add the hotel bill');
      const d = (await get(`/mobile/expense-claims/${c.id}`, field).expect(200)).body.data;
      expect(d.decisionComment).toBe('Add the hotel bill');
      const fresh = (
        await send(
          '/mobile/expense-claims',
          { periodFrom: month0(), periodTo: month0(), items: [{ typeCode: 'MISC', date: A.today, amount: 10 }] },
          field,
        ).expect(200)
      ).body.data;
      expect(fresh).toMatchObject({ decisionComment: null, decidedByName: null });
    });
  });

  it('the decided notice of an attendance correction opens the corrected day', async () => {
    await h.owner.approvalRule.updateMany({
      where: { tenantId: A.tenantId, key: 'attendance_correction_manager' },
      data: { status: 'INACTIVE' },
    });
    const day = addDays(A.today, -2);
    const c = (
      await send(
        '/mobile/attendance/corrections',
        { date: day, kind: 'MARK_PRESENT', reasonCode: 'APP_PROBLEM' },
        field,
      ).expect(200)
    ).body.data as { id: string; approvalRequestId: string | null };
    expect(c.approvalRequestId).toBeNull();
    const got = await noticesOf(['attendance.correction_decided', 'approval.decided'], () =>
      send(`/admin/attendance/corrections/${c.id}/decision`, { decision: 'APPROVE', version: 1 }, admin).expect(200),
    );
    expect(got.map((n) => n.templateKey)).toEqual(['attendance.correction_decided']);
    // before the fix: { id } only — the phone could not open the day
    expect(got[0]!.link).toEqual({ route: 'attendance', params: { date: day, id: c.id } });
  });
});
