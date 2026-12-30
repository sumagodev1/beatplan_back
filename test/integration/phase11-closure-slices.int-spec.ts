import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { subjectOf } from '../fixtures/kpi-fix-expected.js';
import { buildKpiFix, FIX, type KpiFix } from '../fixtures/kpi-fix.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

type Value = { code: string; value: string | null; current?: string; changedSinceClosure?: true };

/**
 * P11-B112: the closure writes the facts of the week slice by slice, person by person, and each statement reads the
 * database as it is when it starts. A visit completed while the closure runs, between two slices, is never lost: the
 * person whose slice comes later is closed with it; the person already written is closed without it, and the live value
 * (its mark) shows it as changed since the closure.
 */
describeDb('Phase 11 B4b — closure in slices: a change between two slices is never lost (P11-B112)', () => {
  let h: Harness;
  let f: KpiFix;
  let admin: Record<string, string> = {};

  const facts = () =>
    h.app
      .get(InsightsFactsJob)
      .runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });
  const completed = async (who: 'A' | 'B') => {
    const r = await h
      .http()
      .post('/api/v1/kpis/values')
      .set(admin)
      .send({ period: { periodId: f.periods.week }, codes: ['completed_visits'], subject: subjectOf(f, who) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body.data as { items: Value[] }).items[0]!;
  };

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KSL',
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, _m, p, body) =>
        h
          .http()
          .post(`/api/v1${p}`)
          .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
          .send(body),
    );
    await facts();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));
    admin = (await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD)).headers;
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('a visit completed between two slices: in the closure of the later person, changed since the closure for the earlier one', async () => {
    // one done visit of A and one of B in the week is put back in progress (a state of the visit's own workflow
    // version), so that it can be completed while the closure runs
    const open = await h.owner.$queryRaw<{ id: string; user_id: string; done: string; busy: string }[]>`
      SELECT DISTINCT ON (v.user_id) v.id::text, v.user_id::text, v.status AS done, b.code AS busy
        FROM visits v
        JOIN LATERAL (SELECT s ->> 'code' AS code
                        FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                       WHERE wd.tenant_id = v.tenant_id AND wd.key = 'visit' AND wd.version = v.workflow_version
                         AND s ->> 'category' = 'IN_PROGRESS' LIMIT 1) b ON true
       WHERE v.tenant_id = ${f.tenantId}::uuid AND v.user_id = ANY(${[f.users.A, f.users.B]}::uuid[])
         AND v.deleted_at IS NULL AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags))
         AND v.planned_date BETWEEN ${FIX.from}::date AND ${FIX.to}::date
         AND v.status = ANY(SELECT s ->> 'code' FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                             WHERE wd.tenant_id = v.tenant_id AND wd.key = 'visit' AND wd.version = v.workflow_version
                               AND s ->> 'category' = 'DONE')
       ORDER BY v.user_id, v.planned_date, v.id`;
    expect(open).toHaveLength(2);
    for (const v of open)
      await h.owner.$executeRaw`UPDATE visits SET status = ${v.busy}, updated_at = now() WHERE id = ${v.id}::uuid`;
    await facts();
    const [earlier, later] = [...open].sort((a, b) => (a.user_id < b.user_id ? -1 : 1)) as [
      (typeof open)[0],
      (typeof open)[0],
    ];
    const who = (id: string) => (id === f.users.A ? 'A' : 'B');
    const before = { early: await completed(who(earlier.user_id)), late: await completed(who(later.user_id)) };
    expect(before.early.value).not.toBeNull();

    // a person per slice (the seven days of the week); when the slice of the later person is about to be written, both
    // visits are completed by somebody else and committed
    const svc = h.app.get(FactsService);
    const size = svc.sliceSize;
    svc.sliceSize = FIX.days.length;
    const real = svc.writeSourcesSlice.bind(svc);
    const seen: string[] = [];
    let done = false;
    const spy = vi.spyOn(svc, 'writeSourcesSlice').mockImplementation(async (t, c, part) => {
      seen.push(part.userIds[0]!);
      expect(new Set(part.userIds).size).toBe(1);
      if (!done && part.userIds[0] === later.user_id) {
        done = true;
        await h.owner.$transaction(async (o) => {
          await o.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          for (const v of [earlier, later])
            await o.$executeRaw`UPDATE visits SET status = ${v.done}, updated_at = now() WHERE id = ${v.id}::uuid`;
        });
      }
      return real(t, c, part);
    });
    try {
      const closure = await h.app
        .get(PrismaService)
        .withTenant(f.tenantId, (t) =>
          h.app.get(WeekClosureService).closeIn(t, f.tenantId, f.periods.week, null, FIX.today),
        );
      expect(closure.status).toBe('DONE');
    } finally {
      spy.mockRestore();
      svc.sliceSize = size;
    }
    expect(done).toBe(true);
    // the earlier person's slice was written before the change
    expect(seen.indexOf(earlier.user_id)).toBeLessThan(seen.indexOf(later.user_id));
    await facts();

    const plusOne = (v: string | null) => (Number(v) + 1).toFixed(2);
    const late = await completed(who(later.user_id));
    expect(late.value).toBe(plusOne(before.late.value));
    expect(late.current).toBeUndefined();
    const early = await completed(who(earlier.user_id));
    expect(early).toMatchObject({
      value: before.early.value,
      current: plusOne(before.early.value),
      changedSinceClosure: true,
    });
  }, 180_000);
});
