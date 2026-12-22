import { DEMO, seedDemo } from '../../prisma/seed-demo.js';
import { act } from '../support/approvals.js';
import { createHarness, describeDb, type Harness, webLogin } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00Z`);

/**
 * PHASE9_CONTRACT module 11 DEMO seed: Rahul's field day — attendance + GPS trail (only times already past), visits with
 * a photo reference, tasks, a ₹6 200 claim waiting at step 1 of 2 in the manager's inbox, a leave request; idempotent.
 */
describeDb('Phase 9 DEMO seed — field day', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('claim + leave reach the manager inbox with period / amount / subject; tasks; idempotent', async () => {
    await seedDemo(h.owner);
    const t = await h.owner.tenant.findFirstOrThrow({ where: { code: DEMO.orgCode } });
    const rahul = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.id, mobile: DEMO.mobile } });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: t.timezone }).format(new Date());
    const counts = async () => ({
      claims: await h.owner.expenseClaim.count({ where: { tenantId: t.id, userId: rahul.id } }),
      leave: await h.owner.leaveRequest.count({ where: { tenantId: t.id, userId: rahul.id } }),
      tasks: await h.owner.task.count({ where: { tenantId: t.id, assigneeUserId: rahul.id } }),
      requests: await h.owner.approvalRequest.count({ where: { tenantId: t.id, requesterUserId: rahul.id } }),
      samples: await h.owner.locationSample.count({ where: { tenantId: t.id, userId: rahul.id } }),
      days: await h.owner.attendanceDay.count({ where: { tenantId: t.id, userId: rahul.id, date: D(today) } }),
    });
    const first = await counts();
    expect(first).toMatchObject({ claims: 1, leave: 1, tasks: 2 });
    expect(first.requests).toBeGreaterThanOrEqual(2);
    expect(first.days).toBeLessThanOrEqual(1);
    if (first.days) {
      const day = await h.owner.attendanceDay.findFirstOrThrow({
        where: { tenantId: t.id, userId: rahul.id, date: D(today) },
      });
      expect(day.checkInAt!.getTime()).toBeLessThanOrEqual(Date.now());
    }
    const mgr = await webLogin(h, DEMO.orgCode, DEMO.managerMobile);
    const inbox = (await h.http().get('/api/v1/approvals/inbox').set(mgr.headers).expect(200)).body.data as {
      id: string;
      version: number;
      entityKey: string;
      step: { index: number; count: number };
      amount: { value: number; currency: string } | null;
      period: { start: string; end: string } | null;
      subject: { id: string } | null;
    }[];
    const claim = inbox.find((i) => i.entityKey === 'expense_claim')!;
    expect(claim).toMatchObject({
      amount: { value: 6200, currency: 'INR' },
      subject: { id: rahul.id },
      step: { index: 0, count: 2 },
    });
    expect(claim.period).not.toBeNull();
    const leave = inbox.find((i) => i.entityKey === 'leave_request')!;
    expect(leave.period).toMatchObject({ start: leave.period!.end });
    // the seeded request works with the engine: step 1 approved by the manager → step 2 resolved and started
    await act(h, mgr, claim.id, 'APPROVE', claim.version).expect(201);
    const after = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: claim.id } });
    expect(after).toMatchObject({ status: 'PENDING', currentStep: 1 });
    expect(
      await h.owner.approvalStepApprover.count({ where: { requestId: claim.id, status: 'PENDING' } }),
    ).toBeGreaterThan(0);
    const tasks = await h.owner.task.findMany({ where: { tenantId: t.id, assigneeUserId: rahul.id } });
    expect(tasks.map((x) => x.status).sort()).toEqual(['OPEN', 'SUBMITTED']);
    // a second seed adds nothing
    await seedDemo(h.owner);
    expect(await counts()).toEqual(first);
    // simulator H3: no camera until Phase 10 → DEMO flags a missing visit photo instead of refusing Complete
    const fresh = await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } });
    expect((fresh.policyDefaults as { visit?: unknown }).visit).toEqual({ evidenceMissingAction: 'FLAG' });
  });
});
