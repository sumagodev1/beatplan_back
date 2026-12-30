import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { DEMO, seedDemo } from '../../prisma/seed-demo.js';
import { addDays, type IsoDay, todayIn } from '../../src/common/dates.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { FactsReader } from '../../src/insights/facts/facts-reader.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { KpiEngine } from '../../src/planning/kpi-engine.js';
import { createPrismaClient, type Tx, withTenantTx } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

/**
 * Phase 11 B3b (PHASE11_CONTRACT §2.6, §11 test list): marks from every trigger (insert, update, delete; old and new
 * person and day; a login writes none), the locks of job and request (barrier tests), a request that cannot get its
 * lock answers the stored value, `building` for a tree whose closure history is not filled, the 00:10 rollover in two
 * time zones, the organization's day of a change at 23:50, and the facts against the Phase 8 engine for every person
 * of the demo organization (except the rules that changed).
 */
const D = (day: string) => new Date(`${day}T00:00:00.000Z`);

describeDb('Phase 11 B3b — marks, locks and facts (§2.6)', () => {
  let h: Harness;
  let app: PrismaClient;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;
  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
    T = await seedTestTenant(h, 'KMK');
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  const facts = () => h.app.get(FactsService);
  const asApp = <R>(tid: string, fn: (tx: Tx) => Promise<R>) => withTenantTx(app, tid, fn);
  /** marks written by `fn` (run as the API role in the organization), as "user|day" */
  const marksOf = async (tid: string, fn: (tx: Tx) => Promise<unknown>) => {
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: tid } });
    await asApp(tid, fn);
    const rows = await h.owner.kpiDirtyMark.findMany({ where: { tenantId: tid } });
    return new Set(rows.map((r) => `${r.userId}|${r.date.toISOString().slice(0, 10)}`));
  };
  const visitDone = async (tid: string) => {
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: tid, key: 'visit', isPublished: true },
    });
    const s = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === 'DONE',
    )!;
    return { status: s.code, workflowVersion: w.version };
  };

  it('the API role may insert marks and delete them, never change them; facts are never deleted by it', async () => {
    const c = new pg.Client({ connectionString: inject('appUrl') });
    await c.connect();
    try {
      const priv = await c.query<{ t: string; p: string; ok: boolean }>(`
        SELECT t, p, has_table_privilege(current_user, t, p) AS ok
          FROM unnest(ARRAY['kpi_dirty_marks','kpi_dirty_marks','kpi_dirty_marks','kpi_daily_facts','kpi_daily_facts',
                            'kpi_period_facts','kpi_fact_state','kpi_daily_facts_default'],
                      ARRAY['INSERT','DELETE','UPDATE','UPDATE','DELETE','UPDATE','DELETE','SELECT']) AS x(t, p)`);
      expect(priv.rows.map((r) => `${r.t} ${r.p} ${r.ok}`)).toEqual([
        'kpi_dirty_marks INSERT true',
        'kpi_dirty_marks DELETE true',
        'kpi_dirty_marks UPDATE false',
        'kpi_daily_facts UPDATE true',
        'kpi_daily_facts DELETE false',
        'kpi_period_facts UPDATE false',
        'kpi_fact_state DELETE false',
        'kpi_daily_facts_default SELECT false',
      ]);
    } finally {
      await c.end();
    }
    // another organization's marks and facts are invisible (FORCE RLS)
    const other = await seedTestTenant(h, 'KMO');
    await h.owner.kpiDirtyMark.create({
      data: { tenantId: other.tenantId, userId: other.userId, date: D('2027-01-04'), reason: 'x' },
    });
    expect(await asApp(T.tenantId, (tx) => tx.kpiDirtyMark.count({ where: { tenantId: other.tenantId } }))).toBe(0);
  });

  it('visits: insert, counted update (old and new person and day), uncounted update, delete', async () => {
    const tid = T.tenantId;
    const done = await visitDone(tid);
    const vid = randomUUID();
    const [u1, u2] = [T.userId, T.managerId];
    const cust = T.customerIds[0]!;
    expect(
      await marksOf(tid, (tx) =>
        tx.visit.create({
          data: {
            id: vid,
            tenantId: tid,
            customerId: cust,
            userId: u1,
            plannedDate: D('2027-01-04'),
            status: 'PLANNED',
            workflowVersion: done.workflowVersion,
          },
        }),
      ),
    ).toEqual(new Set([`${u1}|2027-01-04`]));
    expect(
      await marksOf(tid, (tx) =>
        tx.visit.update({ where: { id: vid }, data: { userId: u2, plannedDate: D('2027-01-05') } }),
      ),
    ).toEqual(new Set([`${u1}|2027-01-04`, `${u2}|2027-01-05`]));
    expect(await marksOf(tid, (tx) => tx.visit.update({ where: { id: vid }, data: { ...done } }))).toEqual(
      new Set([`${u2}|2027-01-05`]),
    );
    // a column no fact reads: no mark
    expect(await marksOf(tid, (tx) => tx.visit.update({ where: { id: vid }, data: { missedReason: 'x' } }))).toEqual(
      new Set(),
    );
    expect(await marksOf(tid, (tx) => tx.visit.delete({ where: { id: vid } }))).toEqual(new Set([`${u2}|2027-01-05`]));
  });

  it('plans and plan items, forms, exceptions and carry-forwards', async () => {
    const tid = T.tenantId;
    const u = T.userId;
    const done = await visitDone(tid);
    const period = await h.owner.planningPeriod.create({
      data: { tenantId: tid, kind: 'WEEK', startDate: D('2027-02-01'), endDate: D('2027-02-07') },
    });
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: tid, key: 'plan', isPublished: true },
    });
    const states = (w.definition as { states: { code: string; category: string }[] }).states;
    const live = states.find((s) => s.category === 'IN_PROGRESS')!.code;
    const draft = states.find((s) => s.category === 'OPEN' || s.category === 'DRAFT')?.code ?? states[0]!.code;
    const plan = await h.owner.plan.create({
      data: {
        tenantId: tid,
        periodId: period.id,
        kind: 'WEEK',
        ownerUserId: u,
        status: draft,
        workflowVersion: w.version,
      },
    });
    const iid = randomUUID();
    expect(
      await marksOf(tid, (tx) =>
        tx.planItem.create({
          data: {
            id: iid,
            tenantId: tid,
            planId: plan.id,
            userId: u,
            date: D('2027-02-02'),
            itemType: 'VISIT',
            state: 'PLANNED',
            customerId: T.customerIds[0]!,
          },
        }),
      ),
    ).toEqual(new Set([`${u}|2027-02-02`]));
    expect(
      await marksOf(tid, (tx) => tx.planItem.update({ where: { id: iid }, data: { date: D('2027-02-03') } })),
    ).toEqual(new Set([`${u}|2027-02-02`, `${u}|2027-02-03`]));
    // the plan's state: all its items
    expect(await marksOf(tid, (tx) => tx.plan.update({ where: { id: plan.id }, data: { status: live } }))).toEqual(
      new Set([`${u}|2027-02-03`]),
    );
    // a form of a visit: the visit's owner on its planned day
    const vid = randomUUID();
    await h.owner.visit.create({
      data: { id: vid, tenantId: tid, customerId: T.customerIds[0]!, userId: u, plannedDate: D('2027-02-04'), ...done },
    });
    let fid = '';
    expect(
      await marksOf(tid, async (tx) => {
        fid = (
          await tx.formSubmission.create({
            data: {
              tenantId: tid,
              formKey: 'visit_capture',
              formVersion: 1,
              entityKey: 'visit',
              recordId: vid,
              data: { orderValue: 5 },
              submittedBy: u,
              operationId: randomUUID(),
            },
          })
        ).id;
      }),
    ).toEqual(new Set([`${u}|2027-02-04`]));
    // the API role cannot delete a submission (append-only); the owner can (erasure): the trigger still marks
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: tid } });
    await h.owner.formSubmission.delete({ where: { id: fid } });
    expect(
      (await h.owner.kpiDirtyMark.findMany({ where: { tenantId: tid } })).map(
        (r) => `${r.userId}|${r.date.toISOString().slice(0, 10)}`,
      ),
    ).toEqual([`${u}|2027-02-04`]);
    // an exception of kind MISSED: the person and day of the exception and of its item; another kind: none
    expect(
      await marksOf(tid, (tx) =>
        tx.exceptionEvent.create({
          data: { tenantId: tid, kind: 'MISSED', userId: u, date: D('2027-02-05'), source: 'SYSTEM', planItemId: iid },
        }),
      ),
    ).toEqual(new Set([`${u}|2027-02-05`, `${u}|2027-02-03`]));
    expect(
      await marksOf(tid, (tx) =>
        tx.exceptionEvent.create({
          data: { tenantId: tid, kind: 'ABSENCE', userId: u, date: D('2027-02-05'), source: 'SYSTEM' },
        }),
      ),
    ).toEqual(new Set());
    expect(
      await marksOf(tid, (tx) =>
        tx.carryForwardRecord.create({
          data: {
            tenantId: tid,
            decision: 'CARRY_FORWARD',
            fromItemId: iid,
            originalUserId: T.managerId,
            originalDate: D('2027-02-06'),
            newUserId: u,
            newDate: D('2027-02-09'),
            chainCount: 1,
          },
        }),
      ),
    ).toEqual(new Set([`${T.managerId}|2027-02-06`, `${u}|2027-02-03`]));
  });

  it('customers and their verification: the creator on the creation day and on the day of the first verification (organization day)', async () => {
    const tid = T.tenantId;
    const u = T.userId;
    const cid = randomUUID();
    // 2027-01-03 20:00 UTC = 4 January 01:30 in Kolkata
    expect(
      await marksOf(tid, (tx) =>
        tx.customer.create({
          data: { id: cid, tenantId: tid, name: 'K', createdBy: u, createdAt: new Date('2027-01-03T20:00:00Z') },
        }),
      ),
    ).toEqual(new Set([`${u}|2027-01-04`]));
    expect(
      await marksOf(tid, (tx) =>
        tx.customerHistory.create({
          data: {
            tenantId: tid,
            customerId: cid,
            version: 2,
            action: 'VERIFIED',
            source: 'WEB',
            createdAt: new Date('2027-01-06T19:00:00Z'),
          },
        }),
      ),
    ).toEqual(new Set([`${u}|2027-01-07`]));
    expect(
      await marksOf(tid, (tx) => tx.customer.update({ where: { id: cid }, data: { verificationStatus: 'X' } })),
    ).toEqual(new Set([`${u}|2027-01-04`, `${u}|2027-01-07`]));
    expect(await marksOf(tid, (tx) => tx.customer.update({ where: { id: cid }, data: { name: 'K2' } }))).toEqual(
      new Set(),
    );
  });

  it('people: a status change marks today, a login none; joining day, status history and placements mark the days they change', async () => {
    const tid = T.tenantId;
    const u = T.userId;
    const today = todayIn('Asia/Kolkata');
    expect(await marksOf(tid, (tx) => tx.user.update({ where: { id: u }, data: { lastLoginAt: new Date() } }))).toEqual(
      new Set(),
    );
    expect(await marksOf(tid, (tx) => tx.user.update({ where: { id: u }, data: { status: 'INACTIVE' } }))).toEqual(
      new Set([`${u}|${today}`]),
    );
    await h.owner.user.update({ where: { id: u }, data: { status: 'ACTIVE' } });
    const prof = await h.owner.employeeProfile.findFirst({ where: { tenantId: tid, userId: u } });
    if (prof) {
      await h.owner.employeeProfile.update({ where: { id: prof.id }, data: { joiningDate: D(addDays(today, -3)) } });
      expect(
        await marksOf(tid, (tx) =>
          tx.employeeProfile.update({ where: { id: prof.id }, data: { joiningDate: D(addDays(today, -1)) } }),
        ),
      ).toEqual(new Set([addDays(today, -3), addDays(today, -2), addDays(today, -1)].map((d) => `${u}|${d}`)));
    }
    expect(
      await marksOf(tid, (tx) =>
        tx.employeeStatusHistory.create({
          data: { tenantId: tid, userId: u, toStatus: 'EXITED', effectiveOn: D(addDays(today, -1)) },
        }),
      ),
    ).toEqual(new Set([`${u}|${addDays(today, -1)}`, `${u}|${today}`]));
    // a placement: its days (at most up to today); ending it marks the days after the new end
    const node = T.nodeIds.ORG_REPORTING!.team!;
    let aid = '';
    expect(
      await marksOf(tid, async (tx) => {
        aid = (
          await tx.nodeUserAssignment.create({
            data: {
              tenantId: tid,
              treeKey: 'ORG_REPORTING',
              nodeId: node,
              userId: T.managerId,
              isPrimary: false,
              effectiveFrom: D(addDays(today, -2)),
            },
          })
        ).id;
      }),
    ).toEqual(new Set([-2, -1, 0].map((k) => `${T.managerId}|${addDays(today, k)}`)));
    expect(
      await marksOf(tid, (tx) =>
        tx.nodeUserAssignment.update({ where: { id: aid }, data: { effectiveTo: D(addDays(today, -2)) } }),
      ),
    ).toEqual(new Set([-1, 0].map((k) => `${T.managerId}|${addDays(today, k)}`)));
  });

  // ───────────────────────────── locks ─────────────────────────────

  /** one DONE visit of the field user on `day`, productive as given; returns its id */
  const doneVisit = async (tid: string, user: string, day: string, productive: boolean) => {
    const id = randomUUID();
    await h.owner.visit.create({
      data: {
        id,
        tenantId: tid,
        customerId: T.customerIds[1]!,
        userId: user,
        plannedDate: D(day),
        ...(await visitDone(tid)),
        productive,
      },
    });
    return id;
  };
  const productiveOn = async (tid: string, user: string, day: string) => {
    const r = await asApp(tid, (tx) =>
      h.app.get(FactsReader).daily(tx, { kind: 'USER', ids: [user] }, day, day, ['productive_visits']),
    );
    return [...r.rows.values()][0]!.productive_visits;
  };
  const runMarks = (tid: string) =>
    h.app.get(InsightsFactsJob).runTenant(tid, { day: '2027-03-15', hhmm: '10:00', only: ['marks'] });

  it('barrier: a change that commits while the job works (marks deleted, sources not read yet) loses nothing', async () => {
    const tid = T.tenantId;
    const day = '2027-03-01';
    const vid = await doneVisit(tid, T.userId, day, false);
    await runMarks(tid);
    expect(await productiveOn(tid, T.userId, day)).toBe('0');
    // 1. begun before the job deletes the marks, committed after: its mark is not deleted (not visible to the job)
    // 2. begun and committed after the job deleted its marks: its own new mark
    const svc = facts();
    const orig = svc.write.bind(svc);
    let open!: pg.Client;
    // once: the open change commits inside the first chunk (a later chunk writes as usual)
    const spy = vi.spyOn(svc, 'write').mockImplementationOnce(async (tx, c, pairs) => {
      await open.query('COMMIT');
      await open.end();
      return orig(tx, c, pairs);
    });
    try {
      open = new pg.Client({ connectionString: inject('appUrl') });
      await open.connect();
      await open.query('BEGIN');
      await open.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tid]);
      await open.query(`UPDATE visits SET productive = true WHERE id = $1`, [vid]);
      // a second (committed) mark so the job has something to pick
      await h.owner.kpiDirtyMark.create({ data: { tenantId: tid, userId: T.userId, date: D(day), reason: 'test' } });
      // one chunk of the job (the next chunk would take the change's own mark, review S1)
      await asApp(tid, (tx) => svc.chunkOnce(tx, tid, '2027-03-15', 10));
    } finally {
      spy.mockRestore();
    }
    // the job read the sources after the commit: right already, and the change's mark is still there
    expect(await productiveOn(tid, T.userId, day)).toBe('1');
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: tid, userId: T.userId, date: D(day) } })).toBe(1);
    await runMarks(tid);
    expect(await productiveOn(tid, T.userId, day)).toBe('1');
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: tid } })).toBe(0);
  });

  it('barrier: a request and the job on the same person at the same time — the last value is right', async () => {
    const tid = T.tenantId;
    const day = '2027-03-02';
    const vid = await doneVisit(tid, T.userId, day, false);
    const svc = facts();
    const orig = svc.write.bind(svc);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let inJob!: () => void;
    const jobHolds = new Promise<void>((r) => (inJob = r));
    let first = true;
    const spy = vi.spyOn(svc, 'write').mockImplementation(async (tx, c, pairs) => {
      if (first) {
        first = false;
        inJob();
        await gate; // the job holds the person's lock and has read nothing yet
      }
      return orig(tx, c, pairs);
    });
    try {
      const job = runMarks(tid);
      await jobHolds;
      // meanwhile the visit becomes productive and a request asks for the person (waits for the job's lock)
      await h.owner.visit.update({ where: { id: vid }, data: { productive: true } });
      const req = svc.refresh(tid, [T.userId], '2027-03-15');
      await new Promise((r) => setTimeout(r, 300));
      release();
      await job;
      expect(await req).toEqual({ fresh: true });
    } finally {
      spy.mockRestore();
    }
    expect(await productiveOn(tid, T.userId, day)).toBe('1');
  });

  it('a request that does not get its lock within 2 seconds answers the stored value with asOf', async () => {
    const tid = T.tenantId;
    await h.owner.kpiDirtyMark.create({
      data: { tenantId: tid, userId: T.userId, date: D('2027-03-03'), reason: 'test' },
    });
    const c = new pg.Client({ connectionString: inject('appUrl') });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `kpi-facts:${tid}:${T.userId.toLowerCase()}`,
      ]);
      const t0 = Date.now();
      const r = await facts().refresh(tid, [T.userId], '2027-03-15');
      const ms = Date.now() - t0;
      expect(r.fresh).toBe(false);
      expect(r.fresh === false && r.asOf).toBeInstanceOf(Date);
      expect(ms).toBeGreaterThanOrEqual(1_900);
      expect(ms).toBeLessThan(6_000);
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
    // the mark stays for the job
    expect(
      await h.owner.kpiDirtyMark.count({ where: { tenantId: tid, userId: T.userId, date: D('2027-03-03') } }),
    ).toBe(1);
  });

  it('a node of a tree whose closure history is still being filled answers building, never a partial sum', async () => {
    const tid = T.tenantId;
    const root = T.nodeIds.ORG_REPORTING!.root!;
    await h.owner.hierarchyClosureHistoryFill.create({ data: { tenantId: tid, treeKey: 'ORG_REPORTING' } });
    try {
      const r = await asApp(tid, (tx) =>
        h.app
          .get(FactsReader)
          .daily(tx, { kind: 'NODE', treeKey: 'ORG_REPORTING', ids: [root] }, '2027-03-01', '2027-03-07', [
            'completed_visits',
          ]),
      );
      expect(r.building).toEqual({ from: '2027-03-08' });
      expect(r.rows.size).toBe(0);
      // persons and the organization do not depend on the tree
      const u = await asApp(tid, (tx) =>
        h.app
          .get(FactsReader)
          .daily(tx, { kind: 'USER', ids: [T.userId] }, '2027-03-01', '2027-03-07', ['completed_visits']),
      );
      expect(u.building).toBeUndefined();
    } finally {
      await h.owner.hierarchyClosureHistoryFill.deleteMany({ where: { tenantId: tid, treeKey: 'ORG_REPORTING' } });
    }
  });

  it('B3c (v2.3): every computed person-day has its attendance, task, approval, GPS and claim measures (0 = none); a person without rows reads 0', async () => {
    const tid = T.tenantId;
    const day = '2027-03-09';
    await doneVisit(tid, T.userId, day, true);
    await runMarks(tid);
    const r = await asApp(tid, (tx) =>
      h.app
        .get(FactsReader)
        .daily(tx, { kind: 'USER', ids: [T.userId, T.managerId] }, day, day, ['completed_visits', 'tasks_due']),
    );
    expect(r.rows.get(T.userId)).toEqual({ completed_visits: '1', tasks_due: '0' });
    expect(r.rows.get(T.managerId)).toEqual({ completed_visits: '0', tasks_due: '0' });
  });

  // ───────────────────────────── time zones, rollover ─────────────────────────────

  it('rollover at 00:10 organization time (Asia/Kolkata and America/New_York): yesterday and today for everybody, once a day', async () => {
    const ny = await seedTestTenant(h, 'KNY');
    await h.owner.tenant.update({ where: { id: ny.tenantId }, data: { timezone: 'America/New_York' } });
    const job = h.app.get(InsightsFactsJob);
    const users = await h.owner.user.count({ where: { tenantId: ny.tenantId } });
    const marks = async (tid: string) =>
      new Set(
        (await h.owner.kpiDirtyMark.findMany({ where: { tenantId: tid, reason: 'rollover' } })).map((m) =>
          m.date.toISOString().slice(0, 10),
        ),
      );
    // 04:50 UTC on 11 January = 23:50 on the 10th in New York, 10:20 in Kolkata
    let r = await job.runTenant(ny.tenantId, { now: new Date('2027-01-11T04:50:00Z'), only: ['rollover'] });
    expect([...(await marks(ny.tenantId))].sort()).toEqual(['2027-01-09', '2027-01-10']);
    expect(r.rolloverMarks).toBe(users * 2);
    // 00:05 on the 11th: not yet
    r = await job.runTenant(ny.tenantId, { now: new Date('2027-01-11T05:05:00Z'), only: ['rollover'] });
    expect(r.rolloverMarks ?? 0).toBe(0);
    // 00:10: yesterday and today, then never again that day
    r = await job.runTenant(ny.tenantId, { now: new Date('2027-01-11T05:10:00Z'), only: ['rollover'] });
    expect([...(await marks(ny.tenantId))].sort()).toEqual(['2027-01-09', '2027-01-10', '2027-01-11']);
    r = await job.runTenant(ny.tenantId, { now: new Date('2027-01-11T09:00:00Z'), only: ['rollover'] });
    expect(r.rolloverMarks ?? 0).toBe(0);
    // Kolkata: 18:35 UTC on 10 January = 00:05 on the 11th (not yet; the 10th is covered by the 11th's rollover)
    const k = await seedTestTenant(h, 'KKO');
    await h.owner.tenant.update({ where: { id: k.tenantId }, data: { timezone: 'Asia/Kolkata' } });
    await job.runTenant(k.tenantId, { now: new Date('2027-01-10T18:35:00Z'), only: ['rollover'] });
    expect([...(await marks(k.tenantId))]).toEqual([]);
    await job.runTenant(k.tenantId, { now: new Date('2027-01-10T18:40:00Z'), only: ['rollover'] });
    expect([...(await marks(k.tenantId))].sort()).toEqual(['2027-01-10', '2027-01-11']);
  });

  it('a customer created at 23:50 counts on that organization day in New York, on the next one in Kolkata', async () => {
    const ny = await seedTestTenant(h, 'KNZ');
    await h.owner.tenant.update({ where: { id: ny.tenantId }, data: { timezone: 'America/New_York' } });
    const at = new Date('2027-01-11T04:50:00Z'); // 23:50 on the 10th in New York, 10:20 on the 11th in Kolkata
    for (const t of [ny, T]) {
      // the marks of a fresh organization (a year of hierarchy assignments) are not this case: without them one run of
      // the step does it whatever the load; then run until none is left
      await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: t.tenantId } });
      await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: t.tenantId } });
      await h.owner.customer.create({
        data: { id: randomUUID(), tenantId: t.tenantId, name: 'late', createdBy: t.userId, createdAt: at },
      });
      for (let i = 0; i < 10 && (await h.owner.kpiDirtyMark.count({ where: { tenantId: t.tenantId } })) > 0; i++)
        await h.app.get(InsightsFactsJob).runTenant(t.tenantId, { day: '2027-01-11', hhmm: '10:00', only: ['marks'] });
      expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: t.tenantId } })).toBe(0);
    }
    const day = async (tid: string, user: string, d: string) =>
      (
        await asApp(tid, (tx) =>
          h.app.get(FactsReader).daily(tx, { kind: 'USER', ids: [user] }, d, d, ['new_customers']),
        )
      ).rows.get(user)!.new_customers;
    expect([await day(ny.tenantId, ny.userId, '2027-01-10'), await day(ny.tenantId, ny.userId, '2027-01-11')]).toEqual([
      '1',
      '0',
    ]);
    expect([await day(T.tenantId, T.userId, '2027-01-10'), await day(T.tenantId, T.userId, '2027-01-11')]).toEqual([
      '0',
      '1',
    ]);
  });

  // ───────────────────────────── the old engine ─────────────────────────────

  it('facts = KpiEngine.measuresMany for every person of the demo organization', async () => {
    await seedDemo(h.owner);
    const t = await h.owner.tenant.findFirstOrThrow({ where: { code: DEMO.orgCode } });
    const today = todayIn(t.timezone);
    const from = addDays(today, -40);
    const to = addDays(today, 14);
    const users = (await h.owner.user.findMany({ where: { tenantId: t.id }, select: { id: true } })).map((u) => u.id);
    const days: IsoDay[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
    const engine = h.app.get(KpiEngine);
    const { fromFacts, fromEngine, visits } = await asApp(t.id, async (tx) => {
      const c = await facts().context(tx, t.id, today);
      await facts().write(tx, c, { userIds: users.flatMap((u) => days.map(() => u)), days: users.flatMap(() => days) });
      const keys = [
        'planned_visits',
        'completed_visits',
        'completed_planned_visits',
        'unplanned_visits',
        'planned_activities',
        'activities_done',
        // §2.9: the engine has the rules of the facts (X5, X7, X15 to X17)
        'missed_visits',
        'pending_visits',
        'carry_forward_count',
        'new_customers',
        ...c.dynKeys,
      ];
      const r = await h.app.get(FactsReader).daily(tx, { kind: 'USER', ids: users }, from, to, keys);
      const m = await engine.measuresMany(
        tx,
        users.map((id) => ({ kind: 'USER' as const, id })),
        from,
        to,
        await engine.definitions(tx),
      );
      const pick = (x: Record<string, unknown>) => keys.map((k) => `${k}=${Number(x[k] ?? 0)}`).join(' ');
      return {
        fromFacts: users.map((u) => `${u} ${pick(r.rows.get(u)!)}`),
        fromEngine: users.map((u) => `${u} ${pick(m.get(`USER:${u}`)!)}`),
        visits: await tx.visit.count({ where: { plannedDate: { gte: D(from), lte: D(to) } } }),
      };
    });
    expect(visits).toBeGreaterThan(0);
    expect(fromFacts).toEqual(fromEngine);
  }, 120_000);
});
