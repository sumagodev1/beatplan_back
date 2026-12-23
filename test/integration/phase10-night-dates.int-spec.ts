import { randomUUID } from 'node:crypto';
import { afterEach, vi } from 'vitest';
import { addDays, dayToDate, localTimeIn, startOfDayIn, todayIn } from '../../src/common/dates.js';
import { PlansService } from '../../src/planning/plans.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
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

/**
 * After-midnight review (2026-12-24, 00:30 IST): "today" and day-only dates are the organization's (Asia/Kolkata),
 * never the UTC date (a day behind from 00:00 to 05:30 IST) nor the database session's CURRENT_DATE (UTC).
 * Each case fails on the code before the fix at any hour of the day: the clock is fixed at 00:30 IST — by the data
 * (a note written at 00:30 IST), by a fixed `Date` (plan guards), or by an organization timezone whose date differs
 * from the UTC date right now (SQL that reads the database clock, which a test cannot fix).
 */
describeDb('Phase 10 — organization day after midnight (fixed clock 00:30 IST)', () => {
  const TZ = 'Asia/Kolkata';
  const api = '/api/v1';
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'NGA');
    B = await seedTestTenant(h, 'NGB', { hierarchy: 'demo' });
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    // the manager's phone (customer.record.view; the visit belongs to a person in the manager's scope)
    field = await login(h, A.code, '9876543211');
  });
  afterAll(async () => h?.close());
  afterEach(() => vi.useRealTimers());

  it('customer history (web 360 and phone): a visit not started yet sits at the start of its day in IST, below a note of 00:30 IST that day', async () => {
    const day = addDays(A.today, 30);
    const cid = A.customerIds[0]!;
    const visitId = randomUUID();
    await h.owner.visit.create({
      data: {
        id: visitId,
        tenantId: A.tenantId,
        customerId: cid,
        userId: A.userId,
        plannedDate: dayToDate(day),
        sequence: 1,
        status: 'PLANNED',
        workflowVersion: 1,
        source: 'PLANNED',
        createdBy: A.managerId,
      },
    });
    const note = await h.owner.customerNote.create({
      data: {
        tenantId: A.tenantId,
        customerId: cid,
        authorUserId: A.userId,
        text: 'Shop opened after midnight',
        createdAt: localTimeIn(day, '00:30', TZ),
      },
    });
    const dayStart = startOfDayIn(day, TZ).toISOString(); // 18:30Z the evening before
    // web 360
    const web = (await h.http().get(`${api}/admin/customers/${cid}/360`).set(admin.headers).expect(200)).body.data
      .timeline as { id: string; at: string }[];
    const wv = web.findIndex((x) => x.id === `v:${visitId}`);
    const wn = web.findIndex((x) => x.id === `n:${note.id}`);
    expect(web[wv]!.at).toBe(dayStart); // before the fix: `${day}T00:00:00.000Z` = 05:30 IST
    expect(wn).toBeGreaterThanOrEqual(0);
    expect(wn).toBeLessThan(wv); // newest first: the 00:30 note above the day's plan
    // phone timeline
    const phone = (
      await h
        .http()
        .get(`${api}/mobile/customers/${cid}/timeline?limit=100`)
        .set(field.headers)
        .expect((r) => expect(r.status, JSON.stringify(r.body)).toBe(200))
    ).body.data.items as { kind: string; refId: string; at: string; dateOnly: boolean; date: string | null }[];
    const pv = phone.findIndex((x) => x.kind === 'VISIT' && x.refId === visitId);
    const pn = phone.findIndex((x) => x.kind === 'NOTE' && x.refId === note.id);
    expect(phone[pv]).toMatchObject({ at: dayStart, dateOnly: true, date: day });
    expect(pn).toBeGreaterThanOrEqual(0);
    expect(pn).toBeLessThan(pv);
  });

  it('plan workflow guards: {"today": []} is the organization day at 00:30 IST (not the UTC date)', async () => {
    const day = '2027-01-15';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(localTimeIn(day, '00:30', TZ)); // 2027-01-14T19:00:00Z
    const plans = h.app.get(PlansService);
    const c = await h.app.get(PrismaService).withTenant(A.tenantId, (tx) => plans.systemCtx(tx, A.tenantId, null));
    expect(c.today).toBe(day);
    const plan = {
      kind: 'WEEKLY',
      status: 'DRAFT',
      ownerUserId: A.userId,
      nodeId: null,
      submittedAt: null,
      approvedAt: null,
      publishedAt: null,
    } as never;
    // before the fix the guard ran without the organization day: {"today": []} = 2027-01-14 (UTC)
    expect(plans.guardPasses({ guard: { '==': [{ today: [] }, day] } }, plan, c.today)).toBe(true);
    expect(plans.guardPasses({ guard: { '==': [{ today: [] }, addDays(day, -1)] } }, plan, c.today)).toBe(false);
    // the `today` fact is there too
    expect(plans.guardPasses({ guard: { '==': [{ var: 'today' }, day] } }, plan, c.today)).toBe(true);
  });

  it('SEC8-M1 own node plan: a placement is current on the organization day (hierarchy_today), not CURRENT_DATE (UTC)', async () => {
    // a timezone whose date differs from the UTC date right now (UTC+14 from 10:00 UTC, else UTC−12): the database
    // clock cannot be fixed, so the organization is put where "after midnight" (or "before midnight") is now
    const ahead = new Date().getUTCHours() >= 10;
    const tz = ahead ? 'Pacific/Kiritimati' : 'Etc/GMT+12';
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { timezone: tz } });
    const orgToday = todayIn(tz);
    const utcToday = new Date().toISOString().slice(0, 10); // the UTC date on purpose
    expect(orgToday).toBe(addDays(utcToday, ahead ? 1 : -1));
    // the manager's seeded placements make way (one primary placement at a time; this organization is this test's)
    const placed = await h.owner.nodeUserAssignment.findMany({ where: { tenantId: B.tenantId, userId: B.managerId } });
    await h.owner.nodeUserAssignment.deleteMany({ where: { tenantId: B.tenantId, userId: B.managerId } });
    const nodeId = Object.values<string>(B.nodeIds.ORG_REPORTING!).find((n) => !placed.some((a) => a.nodeId === n))!;
    // ahead: the placement ended yesterday (organization) = the UTC today → not the actor's node any more;
    // behind: the placement ends today (organization) = the UTC yesterday → still the actor's node
    const endsOn = ahead ? addDays(orgToday, -1) : orgToday;
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: B.tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId,
        userId: B.managerId,
        isPrimary: true,
        effectiveFrom: dayToDate(addDays(orgToday, -5)),
        effectiveTo: dayToDate(endsOn),
      },
    });
    const own = await h.app
      .get(PrismaService)
      .withTenant(B.tenantId, (tx) =>
        h.app.get(PlansService).isOwnPlan(tx, { actorId: B.managerId }, { ownerUserId: null, nodeId }),
      );
    // before the fix (CURRENT_DATE): ahead → true (a person moved away yesterday still refused), behind → false (a
    // person still on the node could decide the node's own plan)
    expect(own).toBe(!ahead);
  });
});
