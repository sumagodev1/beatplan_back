import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject, vi } from 'vitest';
import { addDays, type IsoDay, todayIn } from '../../src/common/dates.js';
import { BACKFILL, FactsBackfill } from '../../src/insights/facts/backfill.js';
import { FactsReader } from '../../src/insights/facts/facts-reader.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { AttendanceFacts } from '../../src/insights/facts/sources/attendance-facts.js';
import { AttendanceContext } from '../../src/attendance/attendance-context.js';
import { FactsRetention, monthsBefore, RETENTION } from '../../src/insights/facts/retention.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import type { TenantStep } from '../../src/jobs/tenant-steps.job.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const TZ = 'Asia/Kolkata';
const monthOf = (d: IsoDay) => `${d.slice(0, 7)}-01`;
const daysIn = (m: IsoDay) => {
  const x = new Date(`${m}T00:00:00Z`);
  x.setUTCMonth(x.getUTCMonth() + 1, 0);
  return x.getUTCDate();
};

/** B3d (PHASE11_CONTRACT §2.6): backfill, retention, monthly node sums, productive again when a task closes. */
describeDb('Phase 11 B3d — backfill, retention, node months, productive', () => {
  let h: Harness;
  let job: InsightsFactsJob;
  const today = todayIn(TZ);

  beforeAll(async () => {
    h = await createHarness();
    job = h.app.get(InsightsFactsJob);
  }, 120_000);

  const policy = async (tenantId: string, patch: Record<string, Record<string, unknown>>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    for (const [k, v] of Object.entries(patch)) pd[k] = { ...(pd[k] ?? {}), ...v };
    await h.owner.tenant.update({ where: { id: tenantId }, data: { policyDefaults: pd as never } });
  };
  const state = async (tenantId: string) =>
    (
      await h.owner.$queryRaw<
        { from: string | null; user: string | null; done: boolean; pdone: boolean; rday: string | null }[]
      >`SELECT backfill_from::text AS "from", backfill_user::text AS "user", backfill_done_at IS NOT NULL AS done,
               productive_done_at IS NOT NULL AS pdone, retention_day::text AS rday
          FROM kpi_fact_state WHERE tenant_id = ${tenantId}::uuid`
    )[0];
  afterAll(async () => {
    await h?.close();
  });

  it.each([
    ['ensure_kpi_fact_partitions', 'kpi_daily_facts_p', 36],
    ['ensure_location_partitions', 'location_samples_p', 24],
  ])('two sessions that create the same new partitions at once both succeed (%s)', async (fn, prefix) => {
    // months ahead that no step has created: 12 sessions of the API role at the same moment. The facts' function takes
    // at most 12 months ahead (B3c audit S5); the B3c spec uses +8..+10, this one +5..+7 (the partitions step of a job
    // run for a day up to two days ahead — phase11-b3d-security — creates up to +4 at the turn of a month)
    const ahead = new Date();
    ahead.setUTCDate(1);
    ahead.setUTCMonth(ahead.getUTCMonth() + 5);
    const from = fn === 'ensure_location_partitions' ? '2032-03-01' : ahead.toISOString().slice(0, 10);
    const clients = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const x = new pg.Client({ connectionString: inject('appUrl') });
        await x.connect();
        await x.query(`SET statement_timeout = '30s'`);
        return x;
      }),
    );
    try {
      const r = await Promise.allSettled(clients.map((x) => x.query(`SELECT ${fn}('${from}'::date, 3) AS n`)));
      expect(r.filter((x) => x.status === 'rejected').map((x) => String(x.reason))).toEqual([]);
      const made = r.map((x) => (x.status === 'fulfilled' ? Number(x.value.rows[0].n) : 0));
      expect(made.reduce((a, b) => a + b, 0)).toBe(3);
    } finally {
      await Promise.all(clients.map((x) => x.end()));
    }
    const names = [0, 1, 2].map((k) => {
      const m = new Date(`${from}T00:00:00Z`);
      m.setUTCMonth(m.getUTCMonth() + k);
      return `${prefix}${m.toISOString().slice(0, 7).replace('-', '')}`;
    });
    const [t] = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_class WHERE relname = ANY(${names})`;
    expect(Number(t!.n)).toBe(3);
  });

  // ───────────────────────────── backfill ─────────────────────────────

  it('backfill: productive first, then the days newest first; it stops after a chunk and goes on at the next person', async () => {
    const A = await seedTestTenant(h, 'B3DB');
    const T = A.tenantId;
    const first = addDays(today, -12);
    await h.owner.tenant.update({ where: { id: T }, data: { createdAt: new Date(`${first}T06:00:00+05:30`) } });
    await h.owner.user.updateMany({ where: { tenantId: T }, data: { createdAt: new Date(`${first}T07:00:00+05:30`) } });
    // a person who came later counts only from their first day
    await h.owner.user.update({
      where: { id: A.managerId },
      data: { createdAt: new Date(`${addDays(today, -5)}T07:00:00+05:30`) },
    });
    await policy(T, { gps: { rawRetentionDays: 7 } });
    // a visit completed before the upgrade, with a productive outcome, still stored as not productive
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'visit', isPublished: true },
    });
    const doneState = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === 'DONE',
    )!.code;
    const vday = addDays(today, -8);
    const vid = randomUUID();
    await h.owner.visit.create({
      data: {
        id: vid,
        tenantId: T,
        customerId: A.customerIds[0]!,
        userId: A.userId,
        plannedDate: D(vday),
        status: doneState,
        workflowVersion: w.version,
        outcome: 'ORDER',
        completedAt: new Date(`${vday}T11:00:00+05:30`),
        productive: false,
      },
    });
    // C8: a row written by B3b before the attendance and tracking columns existed (they are NULL) and that nothing
    // marked since: the backfill writes it again
    const b3b = addDays(today, -4);
    await h.owner.$executeRaw`
      INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, completed_visits)
      VALUES (${T}::uuid, ${A.userId}::uuid, ${b3b}::date, 'LIVE', 0)`;
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    expect(await h.app.get(PrismaService).withTenant(T, (tx) => h.app.get(FactsReader).filled(tx))).toEqual({
      from: null,
      until: null,
      done: false,
      deleted: null,
      emptied: null,
    });
    const b = h.app.get(FactsBackfill);
    const f = h.app.get(FactsService);
    const keep = { ...f.limits, budget: b.limits.budgetMs };
    b.limits.budgetMs = 0; // one chunk per run
    Object.assign(f.limits, { min: 1, max: 3, first: 3 });
    const seen: { from: string | null; user: string | null }[] = [];
    try {
      let runs = 0;
      for (; runs < 200; runs++) {
        await job.runTenant(T, { day: today, hhmm: '00:30', only: ['backfill'] });
        const s = (await state(T))!;
        seen.push({ from: s.from, user: s.user });
        if (runs === 0) {
          // the first run fills visits.productive and nothing else
          expect(s.pdone).toBe(true);
          expect((await h.owner.visit.findUniqueOrThrow({ where: { id: vid } })).productive).toBe(true);
        }
        if (s.done) break;
      }
      expect(runs).toBeLessThan(200);
    } finally {
      b.limits.budgetMs = keep.budget;
      Object.assign(f.limits, { min: keep.min, max: keep.max, first: keep.first });
    }
    // stopped inside a day and went on there
    expect(seen.some((x) => x.user)).toBe(true);
    // newest first: the frontier only moves back
    const froms = seen.map((x) => x.from).filter((x): x is string => !!x);
    expect([...froms].sort().reverse()).toEqual(froms);
    expect((await state(T))!.from).toBe(first);
    expect(await h.app.get(PrismaService).withTenant(T, (tx) => h.app.get(FactsReader).filled(tx))).toEqual({
      from: first,
      // as far as it would have gone back in an older organization
      until: addDays(today, -1 - BACKFILL.days),
      done: true,
      deleted: null,
      emptied: null,
    });
    // every person-day from their first day to the day before yesterday, once, nothing else
    const want = await h.owner.$queryRaw<{ k: string }[]>`
      SELECT u.id::text || '|' || d::date::text AS k FROM users u
       CROSS JOIN generate_series(${first}::date, ${addDays(today, -2)}::date, INTERVAL '1 day') d
       WHERE u.tenant_id = ${T}::uuid AND (u.created_at AT TIME ZONE ${TZ})::date <= d::date ORDER BY 1`;
    const got = await h.owner.$queryRaw<{ k: string }[]>`
      SELECT user_id::text || '|' || date::text AS k FROM kpi_daily_facts
       WHERE tenant_id = ${T}::uuid AND edition = 'LIVE' AND date < ${addDays(today, -1)}::date ORDER BY 1`;
    expect(got.map((r) => r.k)).toEqual(want.map((r) => r.k));
    expect(got.some((r) => r.k.startsWith(`${A.managerId}|${addDays(today, -6)}`))).toBe(false);
    const row = (d: IsoDay) =>
      h.owner.kpiDailyFact.findFirstOrThrow({ where: { tenantId: T, userId: A.userId, date: D(d), edition: 'LIVE' } });
    // the productive visit counts on its day
    expect((await row(vday)).productiveVisits).toBe(1);
    // positions deleted (older than gps.rawRetentionDays = 7): NULL minutes, never 0; distance 0 without a summary
    const old = await row(addDays(today, -9));
    expect([old.expectedMinutes, old.trackedMinutes]).toEqual([null, null]);
    expect(Number(old.distanceKm)).toBe(0);
    const c8 = await row(b3b);
    expect([c8.workingDay, c8.attendedDays, c8.expectedMinutes, c8.trackingRule].map((v) => v !== null)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    const recent = await row(addDays(today, -3));
    expect(recent.expectedMinutes).not.toBeNull();
    // a further run does nothing
    expect(await job.runTenant(T, { day: today, hhmm: '00:30', only: ['backfill'] })).toEqual({});
  });

  it('backfill (B3d review): a person-day that fails even alone is set aside, counted and given back; the rest goes on', async () => {
    const A = await seedTestTenant(h, 'B3DF');
    const T = A.tenantId;
    const first = addDays(today, -6);
    await h.owner.tenant.update({ where: { id: T }, data: { createdAt: new Date(`${first}T06:00:00+05:30`) } });
    await h.owner.user.updateMany({ where: { tenantId: T }, data: { createdAt: new Date(`${first}T07:00:00+05:30`) } });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    const bad = { user: A.managerId, day: addDays(today, -4) };
    const f = h.app.get(FactsService);
    const keep = { ...f.limits };
    Object.assign(f.limits, { min: 1, max: 4, first: 4 });
    const write = f.write.bind(f);
    const spy = vi.spyOn(f, 'write').mockImplementation((tx, c, o) => {
      const hit = o.userIds?.some((u, i) => u === bad.user && o.days?.[i] === bad.day);
      return hit ? Promise.reject(new Error('B3d review: a bad person-day')) : write(tx, c, o);
    });
    let r: Record<string, number>;
    try {
      r = await job.runTenant(T, { day: today, hhmm: '00:30', only: ['backfill'] });
    } finally {
      spy.mockRestore();
      Object.assign(f.limits, keep);
    }
    expect(r).toMatchObject({ backfillSetAside: 1 });
    expect((await state(T))!.done).toBe(true);
    const [st] = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT backfill_set_aside AS n FROM kpi_fact_state WHERE tenant_id = ${T}::uuid`;
    expect(st!.n).toBe(1);
    // set aside as a failed mark (given back to the marks step by the next rollover, after the fresh marks: a range mark
    // — B3d code review M1); every other person-day written
    const marks = await h.owner.kpiDirtyMark.findMany({
      where: { tenantId: T },
      select: { userId: true, date: true, reason: true },
    });
    expect(marks.map((m) => [m.userId, m.date.toISOString().slice(0, 10), m.reason])).toEqual([
      [bad.user, bad.day, 'failed:range:backfill'],
    ]);
    const want = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM users u CROSS JOIN generate_series(${first}::date, ${addDays(today, -2)}::date, INTERVAL '1 day') d
       WHERE u.tenant_id = ${T}::uuid`;
    const got = await h.owner.kpiDailyFact.count({
      where: { tenantId: T, edition: 'LIVE', date: { lt: D(addDays(today, -1)) } },
    });
    expect(got).toBe(Number(want[0]!.n) - 1);
    expect(await h.owner.kpiDailyFact.count({ where: { tenantId: T, userId: bad.user, date: D(bad.day) } })).toBe(0);
  });

  it('backfill and retention (B3d review): in a run of the job they come after the other steps of every organization, with one budget for all', async () => {
    await seedTestTenant(h, 'B3DO');
    await seedTestTenant(h, 'B3DQ');
    const steps = Reflect.get(job, 'steps') as TenantStep[];
    const ran: { key: string; tenant: string; round?: unknown }[] = [];
    const spies = steps.map((s) =>
      s.runChunked
        ? vi
            .spyOn(s, 'runChunked')
            .mockImplementation(
              (_i, tenant, _d, _h, _n, round) => (ran.push({ key: s.key, tenant, round }), Promise.resolve({})),
            )
        : vi
            .spyOn(s, 'run')
            .mockImplementation((_t, tenant) => (ran.push({ key: s.key, tenant }), Promise.resolve({}))),
    );
    try {
      await job.run({ asOf: today, asOfFixed: false, trigger: 'MANUAL', tenantId: null, triggeredBy: null });
    } finally {
      for (const sp of spies) sp.mockRestore();
    }
    // B3d second look: the retention is late too, after today's figures, in the same round
    const LATE = new Set(['backfill', 'gaps', 'retention']);
    // B10: the shortfall look has a round of its own after them (ownRound)
    const OWN = new Set(['shortfall']);
    const late = ran.map((x, i) => (LATE.has(x.key) ? i : -1)).filter((i) => i >= 0);
    const work = ran.map((x, i) => (!LATE.has(x.key) && !OWN.has(x.key) ? i : -1)).filter((i) => i >= 0);
    const own = ran.map((x, i) => (OWN.has(x.key) ? i : -1)).filter((i) => i >= 0);
    expect(new Set(ran.filter((x) => OWN.has(x.key)).map((x) => x.tenant)).size).toBeGreaterThan(1);
    expect(Math.min(...own)).toBeGreaterThan(Math.max(...late));
    const ownRounds = new Set(ran.filter((x) => OWN.has(x.key)).map((x) => x.round));
    expect(ownRounds.size).toBe(1);
    expect(ran.find((x) => LATE.has(x.key))!.round).not.toBe([...ownRounds][0]);
    for (const k of LATE)
      expect(new Set(ran.filter((x) => x.key === k).map((x) => x.tenant)).size, k).toBeGreaterThan(1);
    expect(Math.min(...late)).toBeGreaterThan(Math.max(...work));
    const rounds = new Set(ran.filter((x) => LATE.has(x.key)).map((x) => x.round));
    expect(rounds.size).toBe(1);
    expect([...rounds][0]).toMatchObject({ startedMs: expect.any(Number) });
  });

  // ───────────────────────────── code review C7: the calendar of many days at once ─────────────────────────────

  it('C7: the set-based classification agrees with the per-day one on every pair (calendars, weekly offs, holidays, leave)', async () => {
    const A = await seedTestTenant(h, 'B3DC');
    const T = A.tenantId;
    const d = (n: number) => addDays(today, -n);
    const mk = async (name: string) =>
      (
        await h.owner.user.create({
          data: {
            tenantId: T,
            name,
            mobile: `95${String(Date.now()).slice(-6)}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`,
            employeeCode: `C7-${randomUUID().slice(0, 6)}`,
            createdAt: new Date('2020-01-01T00:00:00Z'),
          } as never,
        })
      ).id;
    const [x, y, z] = [await mk('C7 x'), await mk('C7 y'), await mk('C7 z')];
    const people = [A.userId, A.managerId, A.adminId, x, y, z];
    const c2 = await h.owner.calendar.create({
      data: { tenantId: T, code: 'C7B', name: 'C7 second', labels: {}, isDefault: false, active: true } as never,
    });
    // C2: 2nd and 4th Saturday off, Friday a half day (not a non-working day)
    await h.owner.weeklyOff.createMany({
      data: [
        { tenantId: T, calendarId: c2.id, weekday: 6, weeks: [2, 4], halfDay: false, effectiveFrom: D(d(400)) },
        { tenantId: T, calendarId: c2.id, weekday: 5, weeks: [], halfDay: true, effectiveFrom: D(d(400)) },
      ] as never,
    });
    // x on C2 for a while, y from day -30 on; from day -10 C2 is the default of the organization
    await h.owner.employeeCalendar.createMany({
      data: [
        { tenantId: T, userId: x, calendarId: c2.id, effectiveFrom: D(d(40)), effectiveTo: D(d(20)) },
        { tenantId: T, userId: y, calendarId: c2.id, effectiveFrom: D(d(30)) },
      ] as never,
    });
    await h.owner.defaultCalendarPeriod.create({
      data: { tenantId: T, calendarId: c2.id, effectiveFrom: D(d(10)) } as never,
    });
    // territory: y under a parent node, z on another branch (or nowhere)
    const [edge] = await h.owner.$queryRaw<{ a: string; c: string }[]>`
      SELECT ancestor_id::text AS a, descendant_id::text AS c FROM hierarchy_closure
       WHERE tenant_id = ${T}::uuid AND tree_key = 'TERRITORY' AND depth = 1 LIMIT 1`;
    expect(edge).toBeDefined();
    const [other] = await h.owner.$queryRaw<{ id: string }[]>`
      SELECT n.id::text FROM hierarchy_nodes n
       WHERE n.tenant_id = ${T}::uuid AND n.tree_key = 'TERRITORY' AND n.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM hierarchy_closure c WHERE c.ancestor_id = ${edge!.a}::uuid AND c.descendant_id = n.id)
       LIMIT 1`;
    for (const [u, node] of [
      [y, edge!.c],
      [z, other?.id],
    ] as const)
      if (node)
        await h.owner.nodeUserAssignment.create({
          data: {
            tenantId: T,
            treeKey: 'TERRITORY',
            nodeId: node,
            userId: u,
            isPrimary: true,
            effectiveFrom: D(d(400)),
          },
        });
    const hol = (n: number, over: object) =>
      h.owner.holiday.create({
        data: { tenantId: T, date: D(d(n)), name: `H${n}`, labels: {}, typeCode: 'NATIONAL', optional: false, ...over },
      });
    await hol(50, {});
    await hol(25, { calendarId: c2.id });
    await hol(15, { territoryNodeId: edge!.a });
    await hol(5, { optional: true });
    await hol(6, { deletedAt: new Date() });
    const leave = (u: string, from: number, to: number, over: object) =>
      h.owner.leaveRequest.create({
        data: {
          id: randomUUID(),
          tenantId: T,
          userId: u,
          typeCode: 'CASUAL',
          fromDate: D(d(from)),
          toDate: D(d(to)),
          days: from - to + 1,
          status: 'APPROVED',
          reason: 'C7',
          ...over,
        } as never,
      });
    await leave(x, 35, 33, {});
    await leave(y, 12, 12, { toHalf: 'FIRST', days: 0.5 });
    await leave(z, 12, 12, { fromHalf: 'SECOND', days: 0.5 });
    await leave(z, 3, 3, { status: 'REJECTED' });
    const days: IsoDay[] = [];
    for (let n = 70; n >= 1; n--) days.push(d(n));
    const ctx = h.app.get(AttendanceContext);
    const facts = h.app.get(AttendanceFacts);
    const { one, many, msOne, msMany } = await h.app.get(PrismaService).withTenant(T, async (tx) => {
      let t0 = performance.now();
      const one = new Map<string, unknown>();
      for (const day of days)
        for (const [u, c] of await ctx.classify(tx, day, people))
          one.set(`${u}|${day}`, { off: c.nonWorking ? { kind: c.nonWorking.kind } : null, leave: c.leave ?? null });
      const msOne = performance.now() - t0;
      t0 = performance.now();
      const pairs = days.flatMap((day) => people.map((u) => [u, day] as const));
      const m = await facts.classifyMany(
        tx,
        pairs.map((p) => p[0]),
        pairs.map((p) => p[1]),
      );
      const msMany = performance.now() - t0;
      return { one, many: new Map([...m].map(([k, v]) => [k, v as unknown])), msOne, msMany };
    });
    expect(many.size).toBe(days.length * people.length);
    expect(Object.fromEntries([...many].sort())).toEqual(Object.fromEntries([...one].sort()));
    // not vacuous: every kind is there
    const all = [...many.values()] as { off: { kind: string } | null; leave: { part: string } | null }[];
    for (const k of ['HOLIDAY', 'WEEKLY_OFF'])
      expect(
        all.some((v) => v.off?.kind === k),
        k,
      ).toBe(true);
    for (const p of ['FULL', 'MORNING', 'AFTERNOON'])
      expect(
        all.some((v) => v.leave?.part === p),
        p,
      ).toBe(true);
    expect(many.get(`${y}|${d(15)}`)).toMatchObject({ off: { kind: 'HOLIDAY' } });
    expect(many.get(`${z}|${d(15)}`)).toMatchObject({ off: null });
    process.stdout.write(`C7 classify: per day ${Math.round(msOne)} ms, at once ${Math.round(msMany)} ms\n`);
  });

  // ───────────────────────────── productive again when a task of the visit changes (§2.4, D15) ─────────────────────────────

  it('a task of the visit closes: the visit becomes productive (rule OUTCOME_OR_TASK), its version goes up and its day is marked; reopened, it is not any more; only DONE in or out counts, and the rest stays as first decided', async () => {
    const P = await seedTestTenant(h, 'B3DP');
    const T = P.tenantId;
    await policy(T, { visit: { productiveRule: 'OUTCOME_OR_TASK' } });
    const vw = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'visit', isPublished: true },
    });
    const vDone = (vw.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === 'DONE',
    )!.code;
    const vday = addDays(today, -2);
    const vid = randomUUID();
    // an outcome of the visit that is not productive when the visit is first decided (master data change later)
    const [oc] = await h.owner.$queryRaw<{ id: string; code: string }[]>`
      SELECT mv.id::text, mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.key = 'visit_outcome' AND mv.tenant_id = ${T}::uuid AND mv.active ORDER BY mv.code LIMIT 1`;
    await h.owner.$executeRaw`
      UPDATE master_values SET metadata = metadata || '{"productive": false}'::jsonb WHERE id = ${oc!.id}::uuid`;
    // a visit from before productive_base / productive_rule (both NULL): decided once at the first task change
    await h.owner.visit.create({
      data: {
        id: vid,
        tenantId: T,
        customerId: P.customerIds[0]!,
        userId: P.userId,
        plannedDate: D(vday),
        status: vDone,
        workflowVersion: vw.version,
        completedAt: new Date(`${vday}T11:00:00+05:30`),
        outcome: oc!.code,
        productive: false,
      },
    });
    // the published task workflow of this organization may open a closed task again (workflows are data)
    const tw = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'task', isPublished: true },
    });
    const def = tw.definition as {
      states: { code: string; category: string; terminal?: boolean }[];
      transitions: Record<string, unknown>[];
    };
    const doneState = def.states.find((x) => x.category === 'DONE')!;
    delete doneState.terminal;
    def.transitions.push({
      from: doneState.code,
      to: 'IN_PROGRESS',
      action: 'reopen',
      labels: { en: 'Reopen', hi: 'फिर खोलें', mr: 'पुन्हा उघडा' },
      permissions: ['task.record.close'],
    });
    await h.owner.workflowDefinition.update({ where: { id: tw.id }, data: { definition: def as never } });
    const tid = randomUUID();
    await h.owner.task.create({
      data: {
        tenantId: T,
        id: tid,
        batchId: randomUUID(),
        title: 'linked',
        categoryCode: 'GENERAL',
        dueAt: new Date(`${today}T18:00:00+05:30`),
        assigneeUserId: P.userId,
        status: 'SUBMITTED',
        workflowVersion: tw.version,
        visitId: vid,
      } as never,
    });
    const admin = await webLogin(h, P.code, P.adminEmail, DEMO_PASSWORD);
    const act = async (action: string) => {
      const t = await h.owner.task.findUniqueOrThrow({ where: { id: tid } });
      return h
        .http()
        .post(`/api/v1/admin/tasks/${tid}/transitions`)
        .set(admin.headers)
        .send({ action, version: t.version, comment: 'B3d' });
    };
    const visit = () => h.owner.visit.findUniqueOrThrow({ where: { id: vid } });
    const marked = () => h.owner.kpiDirtyMark.count({ where: { tenantId: T, userId: P.userId, date: D(vday) } });
    const v0 = await visit();
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    // B3d review: a change of state that neither enters nor leaves DONE leaves the visit alone
    const ret = await act('return');
    expect(ret.status, JSON.stringify(ret.body)).toBe(200);
    expect(await visit()).toMatchObject({ version: v0.version, productive: false, productiveBase: null });
    expect(await marked()).toBe(0);
    await h.owner.task.update({ where: { id: tid }, data: { status: 'SUBMITTED' } });
    expect((await act('close')).status).toBe(200);
    const v1 = await visit();
    expect(v1.productive).toBe(true);
    expect(v1.version).toBe(v0.version + 1);
    // the visit from before the columns: its part without the task and its rule decided now, and kept
    expect(v1).toMatchObject({ productiveBase: false, productiveRule: 'OUTCOME_OR_TASK' });
    expect(await marked()).toBeGreaterThan(0);
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    const r = await act('reopen');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const v2 = await visit();
    expect(v2.productive).toBe(false);
    expect(v2.version).toBe(v1.version + 1);
    expect(await marked()).toBeGreaterThan(0);
    // B3d review (P11-B76): the policy and the master data of today do not decide the old visit again — the rule
    // stays as it was decided (a task counts) and its outcome, now productive in the master data, does not count
    await policy(T, { visit: { productiveRule: 'OUTCOME' } });
    await h.owner.$executeRaw`
      UPDATE master_values SET metadata = metadata || '{"productive": true}'::jsonb WHERE id = ${oc!.id}::uuid`;
    await h.owner.task.update({ where: { id: tid }, data: { status: 'SUBMITTED' } });
    expect((await act('close')).status).toBe(200);
    const v3 = await visit();
    expect(v3).toMatchObject({ productive: true, version: v2.version + 1, productiveBase: false });
    expect((await act('reopen')).status).toBe(200);
    expect(await visit()).toMatchObject({ productive: false, version: v3.version + 1, productiveBase: false });

    // a visit completed under the rule OUTCOME (stored with it): a task never makes it productive, even when the
    // policy later counts tasks
    const v4id = randomUUID();
    await h.owner.visit.create({
      data: {
        id: v4id,
        tenantId: T,
        customerId: P.customerIds[0]!,
        userId: P.userId,
        plannedDate: D(vday),
        status: vDone,
        workflowVersion: vw.version,
        completedAt: new Date(`${vday}T12:00:00+05:30`),
        productive: false,
        productiveBase: false,
        productiveRule: 'OUTCOME',
      },
    });
    await policy(T, { visit: { productiveRule: 'OUTCOME_OR_TASK' } });
    await h.owner.task.update({ where: { id: tid }, data: { status: 'SUBMITTED', visitId: v4id } });
    expect((await act('close')).status).toBe(200);
    expect(await h.owner.visit.findUniqueOrThrow({ where: { id: v4id } })).toMatchObject({
      productive: false,
      version: 1,
    });
  });

  it('node months (P11-C62): a team moved away and back through the API on the same day stood still — it has its month row', async () => {
    const A = await seedTestTenant(h, 'B3DM');
    const T = A.tenantId;
    const R = A.nodeIds.ORG_REPORTING!;
    // an old tree: every row of it began long ago
    await h.owner
      .$executeRaw`UPDATE hierarchy_closure_history SET valid_from = '2020-01-01' WHERE tenant_id = ${T}::uuid`;
    await h.owner.$executeRaw`UPDATE hierarchy_node_history SET valid_from = '2020-01-01' WHERE tenant_id = ${T}::uuid`;
    const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const post = (p: string, body: object) =>
      h
        .http()
        .post(`/api/v1/admin/hierarchy${p}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const m2 = (
      await post('/nodes', { treeKey: 'ORG_REPORTING', parentId: R.root, code: 'M2', name: 'M2', reason: 'x' })
    ).body.data as { id: string };
    const parent = (await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team! } })).parentId;
    for (const to of [m2.id, parent]) {
      const team = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: R.team! } });
      const mv = await post(`/nodes/${R.team}/move`, { newParentId: to, version: team.version, reason: 'x' });
      expect(mv.status, JSON.stringify(mv.body)).toBe(200);
    }
    // the history now holds an empty period and two adjoining rows with the same ancestor and depth
    const [e] = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM hierarchy_closure_history
       WHERE tenant_id = ${T}::uuid AND descendant_id = ${R.team}::uuid AND valid_from = valid_to`;
    expect(Number(e!.n)).toBeGreaterThan(0);
    // five people on the team every day of this month
    const people: string[] = [];
    for (let k = 0; k < 5; k++)
      people.push(
        (
          await h.owner.user.create({
            data: {
              tenantId: T,
              name: `C62 ${k}`,
              mobile: `96${String(Date.now()).slice(-6)}${String(k).padStart(2, '0')}`,
              employeeCode: `C62-${randomUUID().slice(0, 6)}`,
            } as never,
          })
        ).id,
      );
    const m = monthOf(today);
    const last = addDays(`${monthsBefore(m, -1)}`, -1);
    await h.owner.$executeRaw`SELECT ensure_kpi_fact_partitions(${m}::date, 1)`;
    for (const u of people)
      await h.owner.$executeRaw`
        INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, distance_km, expected_minutes,
                                     tracked_minutes, tracking_rule, completed_visits)
        SELECT ${T}::uuid, ${u}::uuid, d::date, 'LIVE', ${R.team}::uuid, 2, 60, 50, '{"rule":"x"}'::jsonb, 0
          FROM generate_series(${m}::date, ${last}::date, INTERVAL '1 day') d`;
    const retention = h.app.get(FactsRetention);
    await h.app.get(PrismaService).withTenant(T, (tx) => retention.writeNodeMonths(tx, T, m, last));
    const rows = await h.owner.kpiNodeMonth.findMany({ where: { tenantId: T, nodeId: R.team! } });
    expect(rows.map((r) => [r.people, Number(r.distanceKm)])).toEqual([[5, 5 * 2 * daysIn(m)]]);
  });

  // ───────────────────────────── retention (§2.6 v2.5, §2.7 v2.5) ─────────────────────────────

  it('retention in a suspended organization: node months of a whole month (6 in a parent, 5 in its only child), GPS figures NULL after the summary cut, snapshot values NULL and kept so, old facts and partitions gone', async () => {
    const R = await seedTestTenant(h, 'B3DR');
    const T = R.tenantId;
    const db = h.app.get(PrismaService);
    const M = monthOf(monthsBefore(today, 14));
    const mLast = addDays(monthOf(monthsBefore(M, -1)), -1);
    const O = monthOf(monthsBefore(today, 27));
    const recent = addDays(today, -30);
    // two nodes of the reporting tree: P with C below it, standing still since long before M
    const [lv] = await h.owner.$queryRaw<{ level_id: string }[]>`
      SELECT level_id::text FROM hierarchy_nodes WHERE tenant_id = ${T}::uuid AND tree_key = 'ORG_REPORTING' LIMIT 1`;
    const [P, C] = [randomUUID(), randomUUID()];
    for (const [id, code] of [
      [P, 'B3D-P'],
      [C, 'B3D-C'],
    ])
      await h.owner.$executeRaw`
        INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, code, name)
        VALUES (${id}::uuid, ${T}::uuid, 'ORG_REPORTING', ${lv!.level_id}::uuid, ${code}, ${code})`;
    await h.owner
      .$executeRaw`DELETE FROM hierarchy_closure_history WHERE tenant_id = ${T}::uuid AND (ancestor_id = ANY(${[P, C]}::uuid[]) OR descendant_id = ANY(${[P, C]}::uuid[]))`;
    for (const [a, d, depth] of [
      [P, P, 0],
      [C, C, 0],
      [P, C, 1],
    ] as const)
      await h.owner.$executeRaw`
        INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
        VALUES (${T}::uuid, 'ORG_REPORTING', ${a}::uuid, ${d}::uuid, ${depth}, '2020-01-01')`;
    const users: string[] = [];
    for (let k = 0; k < 6; k++)
      users.push(
        (
          await h.owner.user.create({
            data: {
              tenantId: T,
              name: `R${k}`,
              mobile: `94${String(Date.now()).slice(-6)}${k}${k}`,
              employeeCode: `B3DR-${k}-${randomUUID().slice(0, 4)}`,
              createdAt: new Date('2020-01-01T00:00:00Z'),
            } as never,
          })
        ).id,
      );
    const [p0, ...c5] = users;
    for (const m of [M, O, monthOf(recent)])
      await h.owner.$executeRaw`SELECT ensure_kpi_fact_partitions(${m}::date, 1)`;
    const fill = (u: string, node: string, from: string, to: string, km: number, ex: number, tr: number) =>
      h.owner.$executeRaw`
        INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, distance_km, expected_minutes,
                                     tracked_minutes, tracking_rule, tracking_gaps, completed_visits)
        SELECT ${T}::uuid, ${u}::uuid, d::date, 'LIVE', ${node}::uuid, ${km}, ${ex}, ${tr}, '{"rule":"x"}'::jsonb,
               '[[1, 2]]'::jsonb, 2
          FROM generate_series(${from}::date, ${to}::date, INTERVAL '1 day') d`;
    for (const u of c5) await fill(u, C, M, mLast, 2, 60, 50);
    // the sixth person directly on P: distance and expected minutes, 0 tracked minutes
    await fill(p0!, P, M, mLast, 4, 60, 0);
    await fill(p0!, P, recent, recent, 9, 60, 30);
    await fill(p0!, P, `${O.slice(0, 8)}15`, `${O.slice(0, 8)}15`, 1, 1, 1);
    await h.owner.$executeRaw`
      INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, completed_visits)
      VALUES (${T}::uuid, ${p0}::uuid, ${`${O.slice(0, 8)}15`}::date, 'CLOSED', 3),
             (${T}::uuid, ${p0}::uuid, ${`${M.slice(0, 8)}15`}::date, 'CLOSED', 3)`;
    // periods: a closed week in M, a week of O with period facts, a recent open week
    const period = async (start: IsoDay, status: string) => {
      const id = randomUUID();
      await h.owner.$executeRaw`
        INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date, status)
        VALUES (${id}::uuid, ${T}::uuid, 'WEEK', ${start}::date, ${addDays(start, 6)}::date, ${status})`;
      return id;
    };
    const wM = await period(addDays(M, 7), 'CLOSED');
    const wO = await period(addDays(O, 7), 'CLOSED');
    const wNow = await period(addDays(today, -20), 'OPEN');
    await h.owner.$executeRaw`
      INSERT INTO kpi_period_facts (tenant_id, period_id, user_id, edition, coverage_due)
      VALUES (${T}::uuid, ${wO}::uuid, ${p0}::uuid, 'LIVE', 3), (${T}::uuid, ${wO}::uuid, ${p0}::uuid, 'CLOSED', 3)`;
    await h.owner.$executeRaw`INSERT INTO kpi_period_marks (tenant_id, period_id) VALUES (${T}::uuid, ${wO}::uuid)`;
    await h.owner.$executeRaw`
      INSERT INTO kpi_node_months (tenant_id, tree_key, node_id, month, people, tracked_minutes)
      VALUES (${T}::uuid, 'ORG_REPORTING', ${P}::uuid, ${monthsBefore(O, 1)}::date, 5, 10)`;
    const snap = (pid: string, kind: string, subject: string, code: string, frozen: boolean) =>
      h.owner.$executeRaw`
        INSERT INTO kpi_snapshots (id, tenant_id, period_id, subject_kind, subject_id, kpi_code, target_value,
                                   planned_value, actual_value, gap, achievement_pct, frozen)
        VALUES (gen_random_uuid(), ${T}::uuid, ${pid}::uuid, ${kind}, ${subject}::uuid, ${code}, 100, 90, 80, -20, 80,
                ${frozen})`;
    await snap(wM, 'USER', p0!, 'distance_travelled', true);
    await snap(wM, 'NODE', P, 'tracking_compliance_pct', false);
    await snap(wM, 'USER', p0!, 'completed_visits', true);
    await snap(wNow, 'USER', p0!, 'distance_travelled', false);
    // a partition older than the longest time any organization may keep facts (60 months)
    const old = monthOf(monthsBefore(today, 62));
    const oldName = `kpi_daily_facts_p${old.slice(0, 7).replace('-', '')}`;
    await h.owner.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS ${oldName} PARTITION OF kpi_daily_facts FOR VALUES FROM ('${old}') TO ('${monthOf(monthsBefore(old, -1))}')`,
    );
    await h.owner.tenant.update({ where: { id: T }, data: { status: 'SUSPENDED' } });
    const retention = h.app.get(FactsRetention);
    const counts = async () => ({
      daily: await h.owner.kpiDailyFact.count({ where: { tenantId: T } }),
      gpsNull: await h.owner.kpiDailyFact.count({ where: { tenantId: T, distanceKm: null } }),
      period: await h.owner.kpiPeriodFact.count({ where: { tenantId: T } }),
      snapNull: await h.owner.kpiSnapshot.count({ where: { tenantId: T, actualValue: null } }),
      nodeMonths: await h.owner.kpiNodeMonth.count({ where: { tenantId: T } }),
      partition: Number(
        (await h.owner.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_class WHERE relname = ${oldName}`)[0]!.n,
      ),
    });
    let r: Record<string, number>;
    let off: Record<string, number>;
    const before = await counts();
    try {
      // before 02:00 nothing happens
      expect(await job.runTenant(T, { day: today, hhmm: '01:30', only: ['retention'] })).toEqual({});
      // P11-B73: with deletion off only the node months are written; nothing is emptied or deleted, and the night
      // stays open
      retention.limits.deletes = false;
      // B3d review: while the backfill has not filled a month, its node sums wait (and so does the rest of the night)
      expect(await job.runTenant(T, { day: today, hhmm: '02:20', only: ['retention'] })).toEqual({
        nodeMonthsWaiting: 1,
      });
      // the backfill is still in the oldest month (one day of it is missing)
      await h.owner
        .$executeRaw`UPDATE kpi_fact_state SET backfill_from = ${addDays(O, 1)}::date WHERE tenant_id = ${T}::uuid`;
      expect(await job.runTenant(T, { day: today, hhmm: '02:25', only: ['retention'] })).toEqual({
        nodeMonthsWaiting: 1,
      });
      expect(await counts()).toEqual(before);
      expect((await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: T } })).nodeMonthsThrough).toBeNull();
      await h.owner.$executeRaw`UPDATE kpi_fact_state SET backfill_done_at = now() WHERE tenant_id = ${T}::uuid`;
      off = await job.runTenant(T, { day: today, hhmm: '02:30', only: ['retention'] });
      expect(await counts()).toEqual({ ...before, nodeMonths: before.nodeMonths + 2 });
      expect((await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: T } })).retentionDay).toBeNull();
      retention.limits.deletes = true;
      // the first night with it on only notes its day (P11-B218); the next one deletes
      const open = await counts();
      expect(await job.runTenant(T, { day: today, hhmm: '02:35', only: ['retention'] })).toEqual({});
      expect(await counts()).toEqual(open);
      await h.owner.kpiFactState.update({ where: { tenantId: T }, data: { retentionDay: D(addDays(today, -1)) } });
      r = await job.runTenant(T, { day: today, hhmm: '02:40', only: ['retention'] });
    } finally {
      retention.limits.deletes = RETENTION.deletes;
      await h.owner.tenant.update({ where: { id: T }, data: { status: 'ACTIVE' } });
    }
    expect(off).toEqual({ nodeMonths: 2 });
    // the first night that deletes writes the months that are still whole once more (P11-C62)
    expect(r).toMatchObject({ factPartitionsDropped: 1, periodFactsPurged: 2, nodeMonthsPurged: 1, nodeMonths: 2 });
    expect(r.snapshotsEmptied).toBe(2);
    // node months of M: C all three; P minus C = the one person: distance and expected NULL, tracked stored
    const nm = await h.owner.kpiNodeMonth.findMany({ where: { tenantId: T }, orderBy: { people: 'asc' } });
    expect(
      nm.map((x) => [
        x.nodeId,
        x.treeKey,
        x.month.toISOString().slice(0, 10),
        x.people,
        x.distanceKm === null ? null : Number(x.distanceKm),
        x.expectedMinutes === null ? null : Number(x.expectedMinutes),
        x.trackedMinutes === null ? null : Number(x.trackedMinutes),
      ]),
    ).toEqual([
      [C, 'ORG_REPORTING', M, 5, 5 * 2 * daysIn(M), 5 * 60 * daysIn(M), 5 * 50 * daysIn(M)],
      [P, 'ORG_REPORTING', M, 6, null, null, 5 * 50 * daysIn(M)],
    ]);
    // the GPS figures of M are NULL, never 0; the other measures stay; a recent day is untouched
    const live = (u: string, d: string) =>
      h.owner.kpiDailyFact.findFirst({ where: { tenantId: T, userId: u, date: D(d), edition: 'LIVE' } });
    const m15 = (await live(c5[0]!, `${M.slice(0, 8)}15`))!;
    expect([
      m15.distanceKm,
      m15.expectedMinutes,
      m15.trackedMinutes,
      m15.trackingRule,
      m15.trackingGaps,
      m15.completedVisits,
    ]).toEqual([null, null, null, null, null, 2]);
    const rec = (await live(p0!, recent))!;
    expect([Number(rec.distanceKm), rec.trackedMinutes]).toEqual([9, 30]);
    // the CLOSED row of M stays; LIVE and CLOSED of O are gone
    expect(
      await h.owner.kpiDailyFact.count({ where: { tenantId: T, date: D(`${M.slice(0, 8)}15`), edition: 'CLOSED' } }),
    ).toBe(1);
    expect(await h.owner.kpiDailyFact.count({ where: { tenantId: T, date: { lt: D(monthsBefore(today, 25)) } } })).toBe(
      0,
    );
    expect(await h.owner.kpiPeriodFact.count({ where: { tenantId: T, periodId: wO } })).toBe(0);
    const [gone] = await h.owner.$queryRaw<
      { n: bigint }[]
    >`SELECT count(*) AS n FROM pg_class WHERE relname = ${oldName}`;
    expect(Number(gone!.n)).toBe(0);
    // snapshots: the GPS codes of the week in M lose actual, gap and % (frozen or not, person and node)
    const snaps = async () =>
      (
        await h.owner.kpiSnapshot.findMany({
          where: { tenantId: T },
          orderBy: [{ periodId: 'asc' }, { kpiCode: 'asc' }],
        })
      ).map((x) => ({
        p: x.periodId === wM ? 'M' : 'now',
        code: x.kpiCode,
        kind: x.subjectKind,
        v: [x.targetValue, x.plannedValue, x.actualValue, x.gap, x.achievementPct].map((y) =>
          y === null ? null : Number(y),
        ),
      }));
    expect(await snaps()).toEqual(
      expect.arrayContaining([
        { p: 'M', code: 'distance_travelled', kind: 'USER', v: [100, 90, null, null, null] },
        { p: 'M', code: 'tracking_compliance_pct', kind: 'NODE', v: [100, 90, null, null, null] },
        { p: 'M', code: 'completed_visits', kind: 'USER', v: [100, 90, 80, -20, 80] },
        { p: 'now', code: 'distance_travelled', kind: 'USER', v: [100, 90, 80, -20, 80] },
      ]),
    );
    const st = await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: T } });
    expect(st.retentionDay?.toISOString().slice(0, 10)).toBe(today);
    expect(st.gpsCodes).toEqual(expect.arrayContaining(['distance_travelled', 'tracking_compliance_pct']));
    expect(st.gpsCodes).not.toContain('completed_visits');
    // no writer puts them back: the snapshot job's upsert and a plain UPDATE through the API role
    await db.withTenant(T, async (tx) => {
      await tx.$executeRaw`UPDATE kpi_snapshots SET actual_value = 77, gap = 1, achievement_pct = 2 WHERE period_id = ${wM}::uuid`;
      await tx.$executeRaw`
        INSERT INTO kpi_snapshots (id, tenant_id, period_id, subject_kind, subject_id, kpi_code, target_value, actual_value, computed_at)
        VALUES (gen_random_uuid(), ${T}::uuid, ${wM}::uuid, 'NODE', ${C}::uuid, 'distance_travelled', 50, 40, now())
        ON CONFLICT (tenant_id, period_id, subject_kind, subject_id, kpi_code) DO UPDATE
          SET actual_value = EXCLUDED.actual_value WHERE NOT kpi_snapshots.frozen`;
    });
    const after = await snaps();
    expect(after).toEqual(
      expect.arrayContaining([
        { p: 'M', code: 'distance_travelled', kind: 'USER', v: [100, 90, null, null, null] },
        { p: 'M', code: 'distance_travelled', kind: 'NODE', v: [50, null, null, null, null] },
        { p: 'M', code: 'completed_visits', kind: 'USER', v: [100, 90, 77, 1, 2] },
      ]),
    );
    // the same night again: nothing
    expect(await job.runTenant(T, { day: today, hhmm: '03:00', only: ['retention'] })).toEqual({});
  });

  it('retention functions refuse what is not theirs: recent days, another organization, no organization, CLOSED rows by hand', async () => {
    const A = await seedTestTenant(h, 'B3DX');
    const B = await seedTestTenant(h, 'B3DY');
    const old = monthsBefore(today, 30);
    await h.owner.$executeRaw`SELECT ensure_kpi_fact_partitions(${monthOf(old)}::date, 1)`;
    for (const x of [A, B])
      await h.owner.$executeRaw`
        INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, completed_visits)
        VALUES (${x.tenantId}::uuid, ${x.userId}::uuid, ${old}::date, 'LIVE', 1),
               (${x.tenantId}::uuid, ${x.userId}::uuid, ${old}::date, 'CLOSED', 1)`;
    const app = async (tenant: string | null, sql: string, args: unknown[] = []) => {
      const c = new pg.Client({ connectionString: inject('appUrl') });
      await c.connect();
      try {
        await c.query(`SET statement_timeout = '30s'`);
        await c.query('BEGIN');
        if (tenant) await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenant]);
        const r = await c.query(sql, args);
        await c.query('COMMIT');
        return { ok: true as const, rows: r.rows as Record<string, unknown>[] };
      } catch (e) {
        return { ok: false as const, error: String(e) };
      } finally {
        await c.end();
      }
    };
    expect(
      await app(A.tenantId, `SELECT kpi_purge_daily_facts($1::date, 100)`, [monthsBefore(today, 12)]),
    ).toMatchObject({
      ok: false,
      // B3d security review L3: the organization's own period (here the field's default), never below the minimum
      error: expect.stringMatching(/kept at least 25 months/),
    });
    expect(await app(null, `SELECT kpi_purge_daily_facts($1::date, 100)`, [old])).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no organization/),
    });
    expect(await app(A.tenantId, `SELECT kpi_purge_daily_facts($1::date, 0)`, [old])).toMatchObject({ ok: false });
    expect(
      await app(A.tenantId, `SELECT * FROM drop_kpi_fact_partitions_before($1::date)`, [monthsBefore(today, 30)]),
    ).toMatchObject({
      ok: false,
      error: expect.stringMatching(/may be kept 60 months/),
    });
    // a recent period and another organization's period
    const [pa] = await h.owner.$queryRaw<{ id: string }[]>`
      INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date, status)
      VALUES (gen_random_uuid(), ${B.tenantId}::uuid, 'WEEK', ${old}::date, ${addDays(old, 6)}::date, 'CLOSED') RETURNING id::text`;
    expect(await app(A.tenantId, `SELECT kpi_purge_period_facts($1::uuid)`, [pa!.id])).toMatchObject({ ok: false });
    // CLOSED rows by hand, also with the setting the purge uses
    const [own] = await h.owner.$queryRaw<{ id: string }[]>`
      INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date, status)
      VALUES (gen_random_uuid(), ${A.tenantId}::uuid, 'WEEK', ${old}::date, ${addDays(old, 6)}::date, 'CLOSED') RETURNING id::text`;
    await h.owner.$executeRaw`
      INSERT INTO kpi_period_facts (tenant_id, period_id, user_id, edition, coverage_due)
      VALUES (${A.tenantId}::uuid, ${own!.id}::uuid, ${A.userId}::uuid, 'CLOSED', 1)`;
    expect(
      await app(
        A.tenantId,
        `SELECT set_config('app.kpi_retention', 'on', true); DELETE FROM kpi_period_facts WHERE edition = 'CLOSED'`,
      ),
    ).toMatchObject({ ok: false });
    expect(await app(A.tenantId, `SELECT kpi_purge_period_facts($1::uuid) AS n`, [own!.id])).toMatchObject({
      ok: true,
      rows: [{ n: 1 }],
    });
    expect(await app(A.tenantId, `DELETE FROM kpi_daily_facts WHERE date = $1::date`, [old])).toMatchObject({
      ok: false,
      error: expect.stringMatching(/permission denied/),
    });
    // the definer helper is not the API role's
    expect(await app(A.tenantId, `SELECT * FROM kpi_facts_retention_bounds()`)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/permission denied/),
    });
    // the purge takes only the caller's organization, LIVE and CLOSED
    expect(await app(A.tenantId, `SELECT kpi_purge_daily_facts($1::date, 100) AS n`, [addDays(old, 1)])).toMatchObject({
      ok: true,
      rows: [{ n: 2 }],
    });
    expect(await h.owner.kpiDailyFact.count({ where: { tenantId: A.tenantId, date: D(old) } })).toBe(0);
    expect(await h.owner.kpiDailyFact.count({ where: { tenantId: B.tenantId, date: D(old) } })).toBe(2);
    // node months: only the reporting tree, never a row without a value
    const bad = (tree: string, tr: number | null) =>
      app(
        A.tenantId,
        `INSERT INTO kpi_node_months (tenant_id, tree_key, node_id, month, people, tracked_minutes) VALUES ($1, $2, gen_random_uuid(), $3::date, 5, $4)`,
        [A.tenantId, tree, monthOf(old), tr],
      );
    expect(await bad('TERRITORY', 5)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/kpi_node_months_tree_ck/),
    });
    expect(await bad('ORG_REPORTING', null)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/kpi_node_months_value_ck/),
    });
    // another organization's rows through RLS
    expect(
      await app(
        A.tenantId,
        `INSERT INTO kpi_node_months (tenant_id, tree_key, node_id, month, people, tracked_minutes) VALUES ($1, 'ORG_REPORTING', gen_random_uuid(), $2::date, 5, 1)`,
        [B.tenantId, monthOf(old)],
      ),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/row-level security/) });
  });

  it('security check L2: a range mark of one person with only_stored marks only the stored days of that person', async () => {
    const A = await seedTestTenant(h, 'B3DL');
    const T = A.tenantId;
    const from = addDays(today, -12);
    const to = addDays(today, -3);
    await h.owner.$executeRaw`
      INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition)
      SELECT ${T}::uuid, ${A.userId}::uuid, d::date, 'LIVE'
        FROM unnest(${[addDays(today, -10), addDays(today, -7), addDays(today, -4)]}::date[]) d`;
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: T } });
    const expand = async (onlyStored: boolean) => {
      await h.owner.kpiRangeMark.create({
        data: { tenantId: T, userId: A.userId, fromDay: D(from), toDay: D(to), onlyStored, reason: 'test' } as never,
      });
      const f = h.app.get(FactsService);
      await h.app.get(PrismaService).withTenant(T, async (tx) => {
        while ((await f.expandOnce(tx, T)) >= 0);
      });
      const n = await h.owner.kpiDirtyMark.count({ where: { tenantId: T, userId: A.userId } });
      await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
      return n;
    };
    expect(await expand(true)).toBe(3);
    expect(await expand(false)).toBe(10);
  });
});
