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
 * database as it is when it starts; after the last slice the pairs marked since the first one are written once more,
 * together, in one statement. A change that commits while the closure runs counts for every person it touches (a
 * hand-over both) or, committed after that statement, for none of them — its mark makes the live value differ.
 */
describeDb(
  'Phase 11 B4b — closure in slices: a change while it runs counts for all its people or for none (P11-B112)',
  () => {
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

    it('a change between two slices counts for every person it touches; one after the last statement for none', async () => {
      // done visits of A and B in the week are put back in progress (a state of the visit's own workflow version), so that
      // they can be completed while the closure runs: one of each between two slices, a second one of the later person
      // after the closure's last statement on the sources
      const open = await h.owner.$queryRaw<{ id: string; user_id: string; done: string; busy: string; n: number }[]>`
      SELECT * FROM (
        SELECT v.id::text, v.user_id::text, v.status AS done, b.code AS busy,
               row_number() OVER (PARTITION BY v.user_id ORDER BY v.planned_date, v.id)::int AS n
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
                                 AND s ->> 'category' = 'DONE')) x
       WHERE x.n <= 2 ORDER BY x.user_id, x.n`;
      const [first, second] = [f.users.A, f.users.B].sort();
      const visitOf = (u: string, n: number) => open.find((v) => v.user_id === u && v.n === n)!;
      const between = [visitOf(first!, 1), visitOf(second!, 1)];
      const after = visitOf(second!, 2);
      for (const v of [...between, after]) {
        expect(v).toBeDefined();
        await h.owner.$executeRaw`UPDATE visits SET status = ${v.busy}, updated_at = now() WHERE id = ${v.id}::uuid`;
      }
      // planned visit items handed over between the two, in both directions, on two different days
      const item = async (u: string, not?: string) =>
        (
          await h.owner.$queryRaw<{ id: string; date: string }[]>`
          SELECT i.id::text, i.date::text FROM plan_items i
           WHERE i.tenant_id = ${f.tenantId}::uuid AND i.user_id = ${u}::uuid AND i.item_type = 'VISIT'
             AND i.deleted_at IS NULL AND i.date BETWEEN ${FIX.from}::date AND ${FIX.to}::date
             AND i.date::text <> ${not ?? ''}
           ORDER BY i.date, i.id LIMIT 1`
        )[0]!;
      const forth = await item(first!); // first → second
      const back = await item(second!, forth.date); // second → first, another day
      expect([forth, back].every(Boolean)).toBe(true);
      await facts();

      const who = (id: string) => (id === f.users.A ? 'A' : 'B');
      const before = { first: await completed(who(first!)), second: await completed(who(second!)) };
      const planned = (subject: 'north' | 'root') =>
        h
          .http()
          .post('/api/v1/kpis/values')
          .set(admin)
          .send({ period: { periodId: f.periods.week }, codes: ['planned_visits'], subject: subjectOf(f, subject) })
          .then((r) => (r.body.data as { items: Value[] }).items[0]!.value);
      const totals = { north: await planned('north'), root: await planned('root') };
      const day = (u: string, d: string, edition: 'LIVE' | 'CLOSED') =>
        h.owner.kpiDailyFact
          .findFirstOrThrow({ where: { tenantId: f.tenantId, userId: u, date: new Date(`${d}T00:00:00Z`), edition } })
          .then((x) => Number(x.plannedVisits));
      const live = {
        firstForth: await day(first!, forth.date, 'LIVE'),
        secondForth: await day(second!, forth.date, 'LIVE'),
        firstBack: await day(first!, back.date, 'LIVE'),
        secondBack: await day(second!, back.date, 'LIVE'),
      };

      // a person per slice (the seven days of the week); before the slice of the second person somebody else commits the
      // completions and the hand-overs; after the closure's last statement on the sources, one more completion
      const svc = h.app.get(FactsService);
      const size = svc.sliceSize;
      svc.sliceSize = FIX.days.length;
      const real = svc.writeSourcesSlice.bind(svc);
      const seen: string[] = [];
      const commit = (fn: (o: Parameters<Parameters<typeof h.owner.$transaction>[0]>[0]) => Promise<unknown>) =>
        h.owner.$transaction(async (o) => {
          await o.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          await fn(o);
        });
      let changed = false;
      let late = false;
      const spy = vi.spyOn(svc, 'writeSourcesSlice').mockImplementation(async (t, c, part, marked) => {
        if (marked) {
          const out = await real(t, c, part, marked);
          if (!late) {
            late = true;
            await commit((o) => o.$executeRaw`UPDATE visits SET status = ${after.done} WHERE id = ${after.id}::uuid`);
          }
          return out;
        }
        seen.push(part.userIds[0]!);
        expect(new Set(part.userIds).size).toBe(1);
        if (!changed && part.userIds[0] === second) {
          changed = true;
          await commit(async (o) => {
            for (const v of between) await o.$executeRaw`UPDATE visits SET status = ${v.done} WHERE id = ${v.id}::uuid`;
            await o.$executeRaw`UPDATE plan_items SET user_id = ${second}::uuid WHERE id = ${forth.id}::uuid`;
            await o.$executeRaw`UPDATE plan_items SET user_id = ${first}::uuid WHERE id = ${back.id}::uuid`;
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
      expect([changed, late]).toEqual([true, true]);
      expect(seen.indexOf(first!)).toBeLessThan(seen.indexOf(second!));

      // the hand-overs: each item counts once, for its new person, in the closed rows of both days
      expect({
        firstForth: await day(first!, forth.date, 'CLOSED'),
        secondForth: await day(second!, forth.date, 'CLOSED'),
        firstBack: await day(first!, back.date, 'CLOSED'),
        secondBack: await day(second!, back.date, 'CLOSED'),
      }).toEqual({
        firstForth: live.firstForth - 1,
        secondForth: live.secondForth + 1,
        firstBack: live.firstBack + 1,
        secondBack: live.secondBack - 1,
      });
      await facts();
      // … and the node and the organization count every planned visit once
      expect({ north: await planned('north'), root: await planned('root') }).toEqual(totals);
      // the completions between the slices: in the closed value of both people
      const plus = (v: string | null, n: number) => (Number(v) + n).toFixed(2);
      const one = await completed(who(first!));
      expect(one.value).toBe(plus(before.first.value, 1));
      expect(one.current).toBeUndefined();
      // the completion after the last statement: in nobody's closed value; its mark makes the live value differ
      const two = await completed(who(second!));
      expect(two).toMatchObject({
        value: plus(before.second.value, 1),
        current: plus(before.second.value, 2),
        changedSinceClosure: true,
      });
    }, 180_000);
  },
);
