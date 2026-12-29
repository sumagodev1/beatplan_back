import { randomUUID } from 'node:crypto';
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
 * Phase 8 review-fix regressions (PHASE8_CODE_REVIEW_BACK / CLIENTS, UI review; PHASE8_CONTRACT §11.9): sync cursor
 * under a long open transaction (H6), one transactional plan edit, plan states list, plan policy view, approval
 * snapshots for the approver inbox, the org display formats, reserved core approval keys (SEC8-L4), the mobile issue
 * inbox paging, frozen snapshots never rewritten (H4) and one live daily plan per owner and day (M1).
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type Change = { entity: string; id: string; version: number; deleted: boolean };

describeDb('Phase 8 review fixes — contracts and regressions (§11.9)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let field: Session;
  let nextWeekDay = '';

  const send = (
    m: 'post' | 'put' | 'patch',
    path: string,
    body: object,
    s: { headers: Record<string, string> } = admin,
  ) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: { headers: Record<string, string> } = admin) =>
    h.http().get(`${api}${path}`).set(s.headers);
  const rules = (status: 'ACTIVE' | 'INACTIVE') =>
    h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status } });
  const pull = async (s: Session, dataset: string, from?: string) => {
    const changes: Change[] = [];
    let cur = from;
    for (let i = 0; i < 50; i++) {
      const r = (
        await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query({ dataset, ...(cur ? { cursor: cur } : {}) })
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
    A = await seedTestTenant(h, 'P8R', { customers: 8 });
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    const dow = new Date(`${A.today}T00:00:00Z`).getUTCDay() || 7;
    nextWeekDay = shift(A.today, 8 - dow);
  });
  afterAll(async () => h.close());

  it('H6: a row changed inside a long open transaction is not skipped by a cursor taken meanwhile', async () => {
    const first = await pull(field, 'customers');
    const target = A.customerIds[0]!;
    let during: { changes: Change[]; cursor: string } | null = null;
    h.pullWaits = false;
    await h.owner.$transaction(
      async (tx) => {
        await tx.$executeRaw`UPDATE customers SET name = name || ' ·', version = version + 1 WHERE id = ${target}::uuid`;
        // the transaction is still open: the pull must neither show it nor move past it
        during = await pull(field, 'customers', first.cursor);
      },
      { timeout: 30_000 },
    );
    h.pullWaits = true;
    expect(during!.changes.map((c) => c.id)).not.toContain(target);
    const after = await pull(field, 'customers', during!.cursor);
    expect(after.changes.map((c) => c.id)).toContain(target);
  });

  it('(a) one transactional edit: remove + add + update in one call, one version, policy in the detail', async () => {
    await rules('INACTIVE');
    const p = (
      await send('post', '/admin/plans', {
        kind: 'WEEK',
        date: nextWeekDay,
        ownerUserId: A.userId,
        items: [
          { itemType: 'VISIT', customerId: A.customerIds[0], date: nextWeekDay },
          { itemType: 'VISIT', customerId: A.customerIds[1], date: nextWeekDay },
        ],
      }).expect(200)
    ).body.data as { id: string; version: number; items: { id: string; customerId: string }[] };
    const [keep, drop] = p.items;
    const e = await send('post', `/admin/plans/${p.id}/edit`, {
      version: p.version,
      reason: 'review fix (a)',
      remove: [drop!.id],
      update: [{ id: keep!.id, patch: { date: shift(nextWeekDay, 1) } }],
      add: [{ itemType: 'VISIT', customerId: A.customerIds[2], date: nextWeekDay }],
    });
    expect(e.status, JSON.stringify(e.body.error)).toBe(200);
    const d = e.body.data as {
      version: number;
      items: { customerId: string; date: string; state: string }[];
      policy: { allowDuplicateVisits: boolean; maxVisitsPerDay: number };
    };
    expect(d.version).toBe(p.version + 1);
    const live = d.items.filter((i) => i.state !== 'CANCELLED' && i.state !== 'REMOVED');
    expect(live.map((i) => i.customerId).sort()).toEqual([A.customerIds[0], A.customerIds[2]].sort());
    expect(live.find((i) => i.customerId === A.customerIds[0])!.date).toBe(shift(nextWeekDay, 1));
    expect(typeof d.policy.allowDuplicateVisits).toBe('boolean');
    expect(d.policy.maxVisitsPerDay).toBeGreaterThan(0);
    // stale version → 409, nothing applied
    const stale = await send('post', `/admin/plans/${p.id}/edit`, {
      version: p.version,
      reason: 'x',
      remove: [keep!.id],
    });
    expect(stale.status).toBe(409);
    // an empty edit is refused
    expect((await send('post', `/admin/plans/${p.id}/edit`, { version: d.version, reason: 'x' })).status).toBe(400);
    await h.owner.plan.update({ where: { id: p.id }, data: { deletedAt: new Date() } });
  });

  it('(d) the published plan workflow states are listable for filters', async () => {
    const r = (await get('/admin/plans/states').expect(200)).body.data as { code: string; category: string }[];
    expect(r.map((s) => s.code)).toEqual(expect.arrayContaining(['DRAFT', 'SUBMITTED']));
    expect(r.every((s) => typeof s.category === 'string')).toBe(true);
  });

  it('approval snapshot of a submitted plan: ownerName, itemCount, visitCount, days[]', async () => {
    await rules('ACTIVE');
    const day = shift(nextWeekDay, 7);
    const p = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: day,
          ownerUserId: A.userId,
          items: [
            { itemType: 'VISIT', customerId: A.customerIds[3], date: day },
            { itemType: 'VISIT', customerId: A.customerIds[4], date: day },
          ],
        },
        mgr,
      ).expect(200)
    ).body.data as { id: string; version: number };
    const s = await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, mgr);
    expect(s.status, JSON.stringify(s.body.error)).toBe(200);
    const row = await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } });
    expect(row.approvalRequestId).toBeTruthy();
    const req = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } });
    const snap = (req.recordSnapshot as { data: Record<string, unknown> }).data;
    expect(snap).toMatchObject({ itemCount: 2, visitCount: 2, days: [{ date: day, count: 2 }] });
    expect(typeof snap.ownerName).toBe('string');
    await rules('INACTIVE');
  });

  it('UI review: the org display formats are readable by any signed-in web user', async () => {
    const r = (await get('/admin/org-settings/display', mgr).expect(200)).body.data as Record<string, unknown>;
    expect(Object.keys(r)).toEqual(
      expect.arrayContaining(['timezone', 'dateFormat', 'timeFormat', 'currency', 'locale', 'languages']),
    );
    expect(typeof r.timezone).toBe('string');
  });

  it('SEC8-L4: core approval keys cannot become dynamic entity keys', async () => {
    for (const key of ['plan', 'plan_change', 'target', 'carry_forward']) {
      const r = await send('post', '/admin/studio/entities', {
        key,
        labels: { en: 'X' },
        pluralLabels: { en: 'Xs' },
        reason: 'reserved key check',
      });
      expect(r.status, key).toBe(400);
      expect(JSON.stringify(r.body.error)).toContain('RESERVED_KEY');
    }
  });

  it('(f) /mobile/issues: box=all|raised|assigned with the paging envelope', async () => {
    for (let i = 0; i < 3; i++)
      await send('post', '/mobile/issues', { title: `Box ${i}`, operationId: randomUUID() }, field).expect(200);
    const r = await get('/mobile/issues?box=raised&page=1&pageSize=2', field).expect(200);
    expect(r.body.data).toHaveLength(2);
    expect(r.body.pagination).toMatchObject({ hasMore: true, page: 1, pageSize: 2 });
    expect(r.body.pagination.total).toBeGreaterThanOrEqual(3);
    const assigned = await get('/mobile/issues?box=assigned', field).expect(200);
    expect(assigned.body.data).toHaveLength(0);
    expect((await get('/mobile/issues?box=nope', field)).status).toBe(400);
  });

  it('H4: a frozen KPI snapshot is never rewritten by the KPI recompute', async () => {
    const period = await h.owner.planningPeriod.findFirstOrThrow({
      where: { tenantId: A.tenantId, kind: 'WEEK', startDate: { lte: new Date(`${nextWeekDay}T00:00:00Z`) } },
      orderBy: { startDate: 'desc' },
    });
    const snap = await h.owner.kpiSnapshot.create({
      data: {
        tenantId: A.tenantId,
        periodId: period.id,
        subjectKind: 'USER',
        subjectId: A.userId,
        kpiCode: 'completed_visits',
        actualValue: 7,
        frozen: true,
      },
    });
    const { TargetsService } = await import('../../src/planning/targets.service.js');
    const { PrismaService } = await import('../../src/prisma/prisma.service.js');
    const svc = h.app.get(TargetsService);
    await h.app.get(PrismaService).withTenant(A.tenantId, (tx) => svc.recomputeIn(tx, nextWeekDay));
    const after = await h.owner.kpiSnapshot.findUniqueOrThrow({ where: { id: snap.id } });
    expect(Number(after.actualValue)).toBe(7);
    expect(after.frozen).toBe(true);
    expect(after.computedAt.getTime()).toBe(snap.computedAt.getTime());
  });

  it('web review: navigation has org-daily, week closure for viewers, no legacy mgr-beat', async () => {
    type Item = { key: string; permissionKeys?: string[]; children: Item[] };
    const flat = (xs: Item[]): Item[] => xs.flatMap((x) => [x, ...flat(x.children ?? [])]);
    const org = flat((await get('/me/navigation?surface=WEB_ORG').expect(200)).body.data as Item[]).map((x) => x.key);
    expect(org).toEqual(expect.arrayContaining(['org-daily', 'org-week-closure']));
    const m = flat((await get('/me/navigation?surface=WEB_MANAGER', mgr).expect(200)).body.data as Item[]).map(
      (x) => x.key,
    );
    expect(m).not.toContain('mgr-beat');
    const row = await h.owner.navigationItem.findUniqueOrThrow({
      where: { surface_key: { surface: 'WEB_MANAGER', key: 'mgr-week-closure' } },
    });
    expect(row.permissionKeys).toEqual(['plan.record.view', 'period.record.close', 'exception.record.view']);
  });

  it('web review: exception counts per queue (kinds + escalated) in one call, OPEN by default', async () => {
    const r = (await get('/admin/exceptions/counts').expect(200)).body.data as {
      status: string;
      byKind: Record<string, number>;
      escalated: number;
      mine: number;
      total: number;
    };
    expect(r.status).toBe('OPEN');
    expect(Object.keys(r.byKind)).toEqual(expect.arrayContaining(['MISSED', 'PENDING', 'ABSENCE', 'PRESENT_NO_VISIT']));
    expect(r.total).toBe(Object.values(r.byKind).reduce((a, n) => a + n, 0));
    expect(r.escalated).toBeLessThanOrEqual(r.total);
    expect((await get('/admin/exceptions/counts?status=NOPE')).status).toBe(400);
  });

  it('web review: /auth/me carries tenant.formats for every signed-in user', async () => {
    for (const s of [admin, mgr, field] as { headers: Record<string, string> }[]) {
      const me = (await get('/auth/me', s).expect(200)).body.data as { tenant: { formats: Record<string, unknown> } };
      expect(Object.keys(me.tenant.formats)).toEqual(
        expect.arrayContaining(['dateFormat', 'timeFormat', 'timezone', 'currency', 'locale', 'distanceUnit']),
      );
    }
  });

  it('M1: only one live daily plan per owner and day (partial unique index)', async () => {
    const [idx] = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_indexes WHERE indexname = 'plans_one_live_day_per_owner'`;
    expect(Number(idx!.n)).toBe(1);
  });
});
