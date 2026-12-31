import { randomUUID } from 'node:crypto';
import {
  createHarness,
  describeDb,
  type Harness,
  platformLogin,
  runJobAndWait,
  wizardPayload,
} from '../support/harness.js';

type SA = Awaited<ReturnType<typeof platformLogin>>;
const IST = 330 * 60_000;
const localDay = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10);
const plus = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const asDate = (day: string) => new Date(`${day}T00:00:00Z`);

describeDb('Phase 11 — RPT-19 and RPT-20 (contract §4.4)', () => {
  let h: Harness;
  let sa: SA;
  let viewer: SA;
  let support: SA;
  const today = localDay(new Date());

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    viewer = await platformLogin(h, ['PLATFORM_VIEWER']);
    support = await platformLogin(h, ['PLATFORM_SUPPORT']);
  });
  afterAll(() => h.close());

  const get = (path: string, who: SA = viewer) => h.http().get(`/api/v1/platform/reports${path}`).set(who.headers);
  const file = (path: string, who: SA = viewer) =>
    get(path, who)
      .buffer(true)
      .parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => done(null, Buffer.concat(parts)));
      });
  const onboard = async (over: Parameters<typeof wizardPayload>[0] = {}) => {
    const body = wizardPayload(over);
    const r = await h.http().post('/api/v1/platform/tenants').set(sa.headers).send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { id: r.body.data.tenant.id as string, code: body.company.code, name: body.company.name };
  };
  const usage = (tenantId: string, day: string, over: object = {}) =>
    h.owner.usageDaily.create({
      data: {
        tenantId,
        date: asDate(day),
        activeUsersPeriod: 9,
        activeUsersDay: 3,
        totalUsers: 12,
        enabledUsers: 10,
        activeSessions: 0,
        activeDevices: 4,
        hierarchyDepth: 5,
        storageMb: 1536,
        syncOperations: 0,
        completedVisits: 7,
        periodStart: asDate(day),
        ...over,
      },
    });

  it('RPT-19: one row per organization and day, totals of all rows, filters, paging, unmeasured = null', async () => {
    const industry = `IND${randomUUID().slice(0, 6)}`;
    const a = await onboard({ company: { industry }, subscription: { planKey: 'GROWTH' } });
    const b = await onboard({ company: { industry }, subscription: { planKey: 'STARTER' } });
    const [d1, d2] = [plus(today, -2), plus(today, -1)];
    await usage(a.id, d1);
    await usage(a.id, d2, { completedVisits: 5 });
    await usage(b.id, d2, { completedVisits: null });
    await usage(b.id, plus(today, -40));

    const all = (await get(`/rpt-19?industry=${industry}`).expect(200)).body.data;
    expect(all).toMatchObject({ from: plus(today, -30), to: d2, total: 3, hasMore: false });
    expect(all.totals).toEqual({ organizations: 2, visits: 12 });
    expect(all.rows[0]).toEqual({
      date: d1,
      tenantId: a.id,
      orgCode: a.code,
      name: a.name,
      planKey: 'GROWTH',
      planName: expect.any(String),
      activeUsers: 3,
      devices: 4,
      visits: 7,
      storageGb: 1.5,
      apiCalls: null,
    });
    expect(all.rows.find((r: { tenantId: string }) => r.tenantId === b.id).visits).toBeNull();

    const page2 = (await get(`/rpt-19?industry=${industry}&pageSize=2&page=2`).expect(200)).body.data;
    expect(page2).toMatchObject({ total: 3, hasMore: false, totals: { organizations: 2, visits: 12 } });
    expect(page2.rows).toHaveLength(1);
    const starter = (await get(`/rpt-19?industry=${industry}&planKey=STARTER`).expect(200)).body.data;
    expect(starter.rows.map((r: { tenantId: string }) => r.tenantId)).toEqual([b.id]);
    expect((await get(`/rpt-19?industry=${industry}&country=US`).expect(200)).body.data.total).toBe(0);
    expect((await get(`/rpt-19?industry=${industry}&status=ARCHIVED`).expect(200)).body.data.total).toBe(0);
    await get('/rpt-19?from=2026-02-02&to=2026-02-01').expect(400);
    await get('/rpt-19?from=2025-01-01&to=2026-01-01').expect(200);
    await get('/rpt-19?from=2025-01-01&to=2026-01-02').expect(400);
  });

  it('the nightly metering counts the visits completed on the local day', async () => {
    const t = await onboard();
    const day = plus(today, -1);
    const user = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.id } });
    const customer = await h.owner.customer.create({
      data: { id: randomUUID(), tenantId: t.id, code: 'C1', name: 'C1', status: 'ACTIVE', source: 'SYSTEM' } as never,
    });
    const visit = (completedAt: Date | null, deletedAt: Date | null = null) =>
      h.owner.visit.create({
        data: {
          tenantId: t.id,
          id: randomUUID(),
          userId: user.id,
          customerId: customer.id,
          plannedDate: asDate(day),
          status: completedAt ? 'COMPLETED' : 'IN_PROGRESS',
          completedAt,
          deletedAt,
        } as never,
      });
    const start = Date.parse(`${day}T00:00:00Z`) - IST;
    await visit(new Date(start));
    await visit(new Date(start + 86_400_000 - 1));
    await visit(new Date(start - 1));
    await visit(new Date(start + 86_400_000));
    await visit(new Date(start + 1000), new Date());
    await visit(null);
    const r = await runJobAndWait(h, sa.headers, 'usage.metering', {
      tenantId: t.id,
      asOf: day,
      reason: 'RPT-19 test',
    });
    expect(r.body.data.status, JSON.stringify(r.body)).toBe('SUCCEEDED');
    const rows = (await get(`/rpt-19?q=${t.code}`).expect(200)).body.data.rows;
    expect(rows).toMatchObject([{ date: day, visits: 2 }]);
  });

  it('RPT-20: limits, percentages, days left, over 80 %', async () => {
    const a = await onboard({ subscription: { planKey: 'GROWTH' } });
    const row = async (q = '') =>
      (await get(`/rpt-20?q=${a.code}${q}`).expect(200)).body.data as {
        total: number;
        rows: { usersLimit: number; [k: string]: unknown }[];
      };
    const empty = (await row()).rows[0]!;
    expect(empty).toMatchObject({ tenantId: a.id, planKey: 'GROWTH', usersUsed: 0, usersPct: 0, measuredOn: null });
    expect(empty.usersLimit).toBeGreaterThan(0);
    const sub = await h.owner.tenantSubscription.findFirstOrThrow({ where: { tenantId: a.id } });
    expect(empty).toMatchObject({
      subscriptionStatus: sub.status,
      startDate: sub.startDate.toISOString().slice(0, 10),
      endDate: sub.endDate.toISOString().slice(0, 10),
      daysLeft: (sub.endDate.getTime() - asDate(today).getTime()) / 86_400_000,
      paymentStatus: sub.paymentStatus,
    });

    await usage(a.id, today, { enabledUsers: empty.usersLimit * 0.8, storageMb: 0 });
    expect((await row()).rows[0]).toMatchObject({ usersPct: 80, levelsUsed: 5, measuredOn: today });
    expect((await row('&over80=true')).total).toBe(0);
    await h.owner.usageDaily.updateMany({
      where: { tenantId: a.id },
      data: { enabledUsers: empty.usersLimit * 0.8 + 1 },
    });
    expect((await row('&over80=true')).total).toBe(1);
    expect((await row('&over80=false')).total).toBe(1);
    expect((await row('&planKey=STARTER')).total).toBe(0);
  });

  it('status changes count nothing twice: a new plan, an old overdue subscription, a suspension, metering again', async () => {
    const industry = `CHG${randomUUID().slice(0, 6)}`;
    const a = await onboard({ company: { industry }, subscription: { planKey: 'GROWTH' } });
    const b = await onboard({ company: { industry }, subscription: { planKey: 'STARTER' } });
    const [d1, d2] = [plus(today, -2), plus(today, -1)];
    await usage(a.id, d1, { completedVisits: 4 });
    await usage(a.id, d2, { completedVisits: 6 });
    await usage(b.id, d2, { completedVisits: 1 });
    // a: GROWTH ends unpaid, STARTER begins and is unpaid too; b: paid
    const old = await h.owner.tenantSubscription.findFirstOrThrow({ where: { tenantId: a.id } });
    await h.owner.tenantSubscription.update({
      where: { id: old.id },
      data: { status: 'EXPIRED', paymentStatus: 'OVERDUE', endDate: asDate(d1) },
    });
    const starter = await h.owner.subscriptionPlan.findUniqueOrThrow({ where: { key: 'STARTER' } });
    await h.owner.tenantSubscription.create({
      data: {
        tenantId: a.id,
        planId: starter.id,
        billingCycle: old.billingCycle,
        status: 'ACTIVE',
        startDate: asDate(d2),
        endDate: asDate(plus(today, 300)),
        levelsBand: old.levelsBand,
        paymentStatus: 'OVERDUE',
      },
    });
    await h.owner.tenantSubscription.updateMany({ where: { tenantId: b.id }, data: { paymentStatus: 'PAID' } });
    // a suspension and its end in the period
    await h.owner.tenant.update({ where: { id: a.id }, data: { status: 'SUSPENDED' } });
    await h.owner.tenant.update({ where: { id: a.id }, data: { status: 'ACTIVE' } });

    const r19 = (await get(`/rpt-19?industry=${industry}`).expect(200)).body.data;
    expect(r19.totals).toEqual({ organizations: 2, visits: 11 });
    const rowsOf = (id: string) =>
      (r19.rows as { tenantId: string; date: string; planKey: string }[]).filter((r) => r.tenantId === id);
    // one row per organization and day, with the plan of today
    expect(rowsOf(a.id).map((r) => [r.date, r.planKey])).toEqual([
      [d1, 'STARTER'],
      [d2, 'STARTER'],
    ]);
    expect((await get(`/rpt-19?industry=${industry}&planKey=GROWTH`).expect(200)).body.data.total).toBe(0);
    expect((await get(`/rpt-19?industry=${industry}&planKey=STARTER`).expect(200)).body.data.totals).toEqual({
      organizations: 2,
      visits: 11,
    });

    const r20 = (await get(`/rpt-20?q=${a.code}`).expect(200)).body.data;
    expect(r20.total).toBe(1);
    expect(r20.rows[0]).toMatchObject({ planKey: 'STARTER', subscriptionStatus: 'ACTIVE', paymentStatus: 'OVERDUE' });

    const dash = async (q: string) =>
      (await h.http().get(`/api/v1/platform/dashboard?industry=${industry}${q}`).set(viewer.headers).expect(200)).body
        .data as {
        tenantsByStatus: Record<string, number>;
        paymentsOverdue: number;
        subscriptionsByPlan: { planKey: string; status: string; count: number }[];
      };
    const d = await dash('');
    // a is overdue once, b is paid; both organizations once by status; the old subscription stays as EXPIRED history
    expect(d.paymentsOverdue).toBe(1);
    expect(d.tenantsByStatus).toEqual({ ACTIVE: 2 });
    expect(d.subscriptionsByPlan).toEqual([
      { planKey: 'GROWTH', status: 'EXPIRED', count: 1 },
      { planKey: 'STARTER', status: 'ACTIVE', count: 2 },
    ]);
    // the platform filters of the dashboard: plan, status, country
    expect((await dash('&planKey=GROWTH')).tenantsByStatus).toEqual({});
    expect((await dash('&planKey=STARTER')).paymentsOverdue).toBe(1);
    expect((await dash('&status=SUSPENDED')).tenantsByStatus).toEqual({});
    expect((await dash('&country=US')).paymentsOverdue).toBe(0);

    // metering the same day again replaces its row: still one row, the newer count
    const user = await h.owner.user.findFirstOrThrow({ where: { tenantId: b.id } });
    const customer = await h.owner.customer.create({
      data: { id: randomUUID(), tenantId: b.id, code: 'C1', name: 'C1', status: 'ACTIVE', source: 'SYSTEM' } as never,
    });
    const start = Date.parse(`${d2}T00:00:00Z`) - IST;
    await h.owner.visit.create({
      data: {
        tenantId: b.id,
        id: randomUUID(),
        userId: user.id,
        customerId: customer.id,
        plannedDate: asDate(d2),
        status: 'COMPLETED',
        completedAt: new Date(start + 3_600_000),
      } as never,
    });
    for (let i = 0; i < 2; i++) {
      const run = await runJobAndWait(h, sa.headers, 'usage.metering', { tenantId: b.id, asOf: d2, reason: 'B10' });
      expect(run.body.data.status, JSON.stringify(run.body)).toBe('SUCCEEDED');
    }
    const again = (await get(`/rpt-19?q=${b.code}`).expect(200)).body.data;
    expect(again.rows.map((r: { date: string; visits: number }) => [r.date, r.visits])).toEqual([[d2, 1]]);
  });

  it('files in all three formats, in the chosen language, a name is never translated or run, audited', async () => {
    const t = await onboard({ company: { name: '=PAID' } });
    await usage(t.id, plus(today, -1));
    const csv = (await file(`/rpt-20/export?format=CSV&lang=mr&q=${t.code}`).expect(200)).body as Buffer;
    const text = csv.toString('utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text).toContain('सदस्यत्व');
    expect(text).toContain("'=PAID");
    const coded = await onboard({ company: { name: 'ACTIVE' } });
    const named = (await file(`/rpt-20/export?format=CSV&lang=mr&q=${coded.code}`).expect(200)).body as Buffer;
    expect(named.toString('utf8')).toContain(`${coded.code},ACTIVE,`);
    expect(text).not.toMatch(/,(TRIAL|ACTIVE|PENDING|PAID),/);

    const xlsx = await file(`/rpt-19/export?format=XLSX&q=${t.code}`).expect(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect(xlsx.headers['content-disposition']).toMatch(/rpt-19-\d{4}-\d{2}-\d{2}\.xlsx/);
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    const pdf = await file(`/rpt-19/export?format=PDF&lang=hi&q=${t.code}`).expect(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    const audit = await h.owner.platformAuditLog.findMany({
      where: { action: 'platform.export', actorPlatformUserId: viewer.id, entityId: { in: ['rpt-19', 'rpt-20'] } },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((x): unknown => x.metadata)).toMatchObject([
      { export: 'rpt-20', rows: 1, format: 'CSV', filters: { q: t.code } },
      { export: 'rpt-20', rows: 1, format: 'CSV', filters: { q: coded.code } },
      { export: 'rpt-19', rows: 1, format: 'XLSX' },
      { export: 'rpt-19', rows: 1, format: 'PDF' },
    ]);
    await get('/rpt-19/export?format=DOC').expect(400);
    await get('/rpt-19/export').expect(400);
  });

  it('only Super Admin and viewer; nobody without a platform sign-in', async () => {
    for (const p of ['/rpt-19', '/rpt-20', '/rpt-19/export?format=CSV', '/rpt-20/export?format=CSV']) {
      await get(p, support).expect(403);
      await get(p, sa).expect(200);
      await h.http().get(`/api/v1/platform/reports${p}`).expect(401);
    }
  });
});
