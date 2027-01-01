import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { FIX } from '../fixtures/kpi-fix.js';
import { D } from '../fixtures/figure-org.js';
import { ist, RPT, rptFix } from '../fixtures/rpt-fix.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { GPS_COLUMNS } from '../../src/insights/facts/retention.js';
import { GapsFill } from '../../src/insights/facts/gaps-fill.js';
import { MEASURES } from '../../src/insights/kpi/catalogue.js';
import { nearSql, TrackingReports } from '../../src/insights/reports/datasets/tracking.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import type { Tx } from '../../src/prisma/prisma.service.js';
import { inIndexOrder } from '../../src/prisma/without-nested-loops.js';
import { gapsSql, storedRuleSql } from '../../src/tracking/gaps.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { createHarness, describeDb, type Harness, type WebSession } from '../support/harness.js';
import { reportFile } from '../support/report-file.js';

type Row = { cells: Record<string, unknown>; reasons?: Record<string, string> };
type Run = {
  rows: Row[];
  totals: { cells: Record<string, string | null>; reasons?: Record<string, string> };
  pagination: { total: number };
  incomplete?: string;
};
const REASONS = [undefined, ['GPS_OFF'], ['OFFLINE'], ['NO_DATA'], ['OFFLINE', 'NO_DATA']];

/** P11-C89: the gaps of a day are stored with its figures. Times and minutes are typed from the days made here. */
describeDb('Phase 11 — stored tracking gaps (RPT-07)', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  let admin: WebSession;

  beforeAll(async () => {
    h = await createHarness();
    org = await rptFix(h, 'GAP');
    admin = await org.start();
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  const run = async (filters: object, columns?: string[]): Promise<Run> => {
    const r = await h
      .http()
      .post('/api/v1/reports/RPT-07/run')
      .set(admin.headers)
      .send({ filters: { nodeId: org.n.RX, ...filters }, pageSize: 100, ...(columns ? { columns } : {}) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Run;
  };
  const COLUMNS = ['day', 'person', 'gaps', 'longest_gap', 'gap_reasons', 'compliance'];
  const line = (r: Row) => {
    const { day, person, gaps, longest_gap: longest, gap_reasons: why } = r.cells;
    const codes = (why as { code: string }[] | null)?.map((x) => x.code).join('+') || '-';
    const cell = (k: string, v: unknown) => (r.reasons?.[k] ? `(${r.reasons[k]})` : String(v));
    return `${String(day).slice(5)} ${(person as { name: string }).name} ${cell('gaps', gaps)} ${cell('longest_gap', longest)} ${codes}`;
  };
  const lines = async (day: string, reason?: string[]) =>
    (await run({ period: { from: day, to: day }, ...(reason ? { reason } : {}) }, COLUMNS)).rows.map(line);
  const facts = (where: object = {}) =>
    h.owner.kpiDailyFact.findMany({ where: { tenantId: org.tenantId, edition: 'LIVE', ...where } });
  const stored = async (who: string, day: string) =>
    (await facts({ userId: org.p[who]!, date: D(day) }))[0]?.trackingGaps as [number, number][] | null | undefined;
  const forget = () => h.owner.$executeRaw`UPDATE kpi_daily_facts SET tracking_gaps = NULL
    WHERE tenant_id = ${org.tenantId}::uuid AND edition = 'LIVE'`;
  const night = (only: string[]) =>
    h.app.get(InsightsFactsJob).runTenant(org.tenantId, {
      day: FIX.today,
      hhmm: '10:00',
      now: new Date(FIX.now),
      only,
    });
  const attend = (who: string, day: string, from: Date, to: Date | null) =>
    h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: org.tenantId,
        userId: org.p[who]!,
        date: D(day),
        statusCode: 'PRESENT',
        statusCodes: ['PRESENT'],
        checkInAt: from,
        checkOutAt: to,
        source: 'SYNC',
      },
    });
  /** Positions every five minutes, as an upload stores them: the batch asks for the day again. */
  const upload = async (who: string, from: Date, to: Date) => {
    const at: Date[] = [];
    for (let t = from.getTime(); t <= to.getTime(); t += 5 * 60_000) at.push(new Date(t));
    const batchId = randomUUID();
    await h.owner.$executeRaw`
      INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, received_at, lat, lng, accuracy_m, batch_id)
      SELECT gen_random_uuid(), ${org.tenantId}::uuid, ${org.p[who]!}::uuid, t, (t AT TIME ZONE 'Asia/Kolkata')::date,
             now(), 21, 79, 10, ${batchId}::uuid FROM unnest(${at}::timestamptz[]) AS x(t)`;
    await h.owner.$executeRaw`
      INSERT INTO tracking_batches (tenant_id, user_id, batch_id, received, stored, first_sample_at, last_sample_at)
      VALUES (${org.tenantId}::uuid, ${org.p[who]!}::uuid, ${batchId}::uuid, ${at.length}, ${at.length}, ${at[0]}, ${at.at(-1)})`;
  };
  const ms = (day: string, a: string, b: string) => [ist(day, a).getTime(), ist(day, b).getTime()];

  const PERIOD = { from: '2026-12-07', to: FIX.today };
  /** The same questions answered from the stored gaps and from the positions. */
  const same = async (what: string) => {
    await night(['marks']);
    const ask = async () => {
      const out: unknown[] = [];
      for (const reason of REASONS) {
        const r = await run({ period: PERIOD, ...(reason ? { reason } : {}) }, COLUMNS);
        out.push({ rows: r.rows, totals: r.totals, count: r.pagination.total, incomplete: r.incomplete });
      }
      return out;
    };
    const kept = await ask();
    expect((await facts()).filter((f) => f.trackingGaps !== null).length).toBeGreaterThan(5);
    await forget();
    expect(await ask(), what).toEqual(kept);
    const before = await run({ period: PERIOD }, COLUMNS);
    await night(['gaps']);
    expect((await run({ period: PERIOD }, COLUMNS)).rows, `${what}: filled again`).toEqual(before.rows);
  };

  it('from and to of each gap, none as an empty list, today and what has no figures not at all', async () => {
    expect(await stored('P1', RPT.mon)).toEqual([ms(RPT.mon, '11:00', '12:00')]);
    expect(await stored('P2', RPT.mon)).toEqual([]);
    // no check-out: until the end of the day
    expect(await stored('P1', RPT.sat)).toEqual([[ist(RPT.sat, '09:00').getTime(), ist(RPT.sun, '00:00').getTime()]]);
    expect(JSON.stringify((await facts()).map((f) => f.trackingGaps))).toMatch(/^[[\]\d,nul]+$/);
    await same('the week of RPT-FIX');
  });

  it('a day over midnight ends at midnight', async () => {
    const day = '2026-12-08';
    await attend('P2', day, ist(day, '20:00'), ist('2026-12-09', '02:00'));
    await upload('P2', ist(day, '20:00'), ist(day, '23:00'));
    await upload('P2', ist('2026-12-09', '00:10'), ist('2026-12-09', '02:00'));
    await same('midnight');
    expect(await stored('P2', day)).toEqual([[ist(day, '23:00').getTime(), ist('2026-12-09', '00:00').getTime()]]);
    expect(await lines(day)).toEqual(['12-08 P2 1 60 NO_DATA']);
  });

  it('a corrected check-out changes the gaps', async () => {
    const day = '2026-12-10';
    const { id } = await attend('P2', day, ist(day, '09:00'), ist(day, '18:00'));
    await upload('P2', ist(day, '09:00'), ist(day, '18:00'));
    await same('before the correction');
    expect(await lines(day)).toEqual(['12-10 P2 0 0 -']);
    await h.owner.attendanceDay.update({ where: { id }, data: { checkOutAt: ist(day, '19:30') } });
    await same('after the correction');
    expect(await stored('P2', day)).toEqual([ms(day, '18:00', '19:30')]);
    expect(await lines(day)).toEqual(['12-10 P2 1 90 NO_DATA']);
  });

  it('late positions close a gap; an alert that is opened and closed later changes only the reason', async () => {
    const day = '2026-12-11';
    await attend('P2', day, ist(day, '09:00'), ist(day, '13:00'));
    await same('without positions');
    expect(await lines(day)).toEqual(['12-11 P2 1 240 NO_DATA']);
    await upload('P2', ist(day, '09:00'), ist(day, '12:00'));
    await same('with late positions');
    const kept = await stored('P2', day);
    expect(kept).toEqual([ms(day, '12:00', '13:00')]);

    const alert = await h.owner.trackingAlert.create({
      data: { tenantId: org.tenantId, userId: org.p.P2!, kind: 'OFFLINE', startedAt: ist(day, '11:50') },
    });
    expect(await lines(day, ['OFFLINE'])).toEqual(['12-11 P2 1 60 OFFLINE']);
    expect(await lines(day, ['NO_DATA'])).toEqual([]);
    await same('open alert');
    // it was over before the gap began
    await h.owner.trackingAlert.update({ where: { id: alert.id }, data: { endedAt: ist(day, '11:55') } });
    expect(await lines(day, ['OFFLINE'])).toEqual([]);
    expect(await lines(day, ['NO_DATA'])).toEqual(['12-11 P2 1 60 NO_DATA']);
    await same('closed alert');
    expect(await stored('P2', day)).toEqual(kept);
  });

  it('days written in slices have their gaps too, in every slice', async () => {
    const service = h.app.get(FactsService);
    const was = service.sliceSize;
    const past = { expectedMinutes: { gt: 0 }, date: { lt: D(FIX.today) } };
    const gaps = async () =>
      (await facts(past)).map((f) => [f.userId, f.date.toISOString(), JSON.stringify(f.trackingGaps)].join(' ')).sort();
    const before = await gaps();
    expect(before.length).toBeGreaterThan(5);
    await forget();
    await h.owner.kpiDirtyMark.createMany({
      data: (await facts(past)).map((f) => ({
        tenantId: org.tenantId,
        userId: f.userId,
        date: f.date,
        reason: 'test',
      })),
      skipDuplicates: true,
    });
    try {
      service.sliceSize = 1;
      await night(['marks']);
    } finally {
      service.sliceSize = was;
    }
    expect(await gaps()).toEqual(before);
  });

  /**
   * What the statement asks of the index with `column` on a table, read as the application reads. Under row level security
   * only a comparison with a finished value goes into an index, not one that still calculates. For the few rows here
   * PostgreSQL takes any index and any way to join, so in this transaction, which is taken back, there is no other index
   * and the table counts as a large one. Asked with the statistics as the specs before this one left them, with none, and
   * as an organization that came after they were made: of that one PostgreSQL expects hardly a row. With `all` that last
   * one is asked beside all other indexes, the way the application asks: where one row is expected, each of them looks as
   * good as the right one, and a smaller one better. With 25 000 customers of another organization the one with `lat` has a
   * level more than the one of who made them, which holds one value 25 000 times. That is so only while these are all the
   * customers there are, in indexes made new: with those of other specs beside them PostgreSQL expects several rows of an
   * unknown organization, the one with `lat` is the cheapest by far, and there is nothing left to see.
   */
  const indexConditions = async (
    sql: Prisma.Sql,
    table: string,
    column: string,
    all?: <T>(tx: Tx, ask: () => Promise<T>) => Promise<T>,
  ): Promise<string[]> => {
    const found: string[] = [];
    for (const how of ['as they are', 'none', 'without this organization'] as const)
      found.push(...(await indexConditionsWith(how, sql, table, column)));
    if (all) found.push(...(await indexConditionsWith('without this organization', sql, table, null, all)));
    return found;
  };
  const indexConditionsWith = async (
    how: 'as they are' | 'none' | 'without this organization',
    sql: Prisma.Sql,
    table: string,
    column: string | null,
    run: <T>(tx: Tx, ask: () => Promise<T>) => Promise<T> = (_, ask) => ask(),
  ): Promise<string[]> => {
    type Plan = { [k: string]: unknown; Plans?: Plan[] };
    const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
    let found: string[] = [];
    const back = new Error('taken back');
    const tenantId = how === 'without this organization' ? randomUUID() : org.tenantId;
    const asked = h.owner.$transaction(async (tx) => {
      if (!column) {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`DELETE FROM customers WHERE tenant_id <> ${org.tenantId}::uuid`;
        await tx.$executeRaw`INSERT INTO customers (id, tenant_id, code, name, lat, lng, updated_at)
          SELECT gen_random_uuid(), ${org.tenantId}::uuid, 'NEAR-' || g, 'Shop', 20 + g % 150 * 0.002, 73, now() FROM generate_series(1, 25000) g`;
        await tx.$executeRaw`REINDEX TABLE customers`;
      }
      if (how === 'without this organization') await tx.$executeRawUnsafe(`ANALYZE ${table}`);
      if (how === 'none')
        await tx.$executeRaw`DELETE FROM pg_statistic s USING pg_class t WHERE t.oid = s.starelid AND t.relname LIKE ${`${table}%`}`;
      if (column)
        await tx.$executeRaw`UPDATE pg_index x SET indisvalid = FALSE FROM pg_class t
        WHERE t.oid = x.indrelid AND t.relname LIKE ${`${table}%`} AND pg_get_indexdef(x.indexrelid) !~ ${`\\m${column}\\M`}`;
      await tx.$executeRaw`UPDATE pg_class SET reltuples = 100000, relpages = 1 WHERE relkind = 'r' AND relname LIKE ${`${table}%`}`;
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      await tx.$executeRaw`SET LOCAL enable_bitmapscan = off`;
      await tx.$executeRaw`SET LOCAL ROLE beatplan_app`;
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      const [x] = await run(
        tx as Tx,
        () => tx.$queryRaw<{ 'QUERY PLAN': { Plan: Plan }[] }[]>`EXPLAIN (FORMAT JSON) ${sql}`,
      );
      const reads = nodes(x!['QUERY PLAN'][0]!.Plan).filter((n) => String(n['Relation Name']).startsWith(table));
      found = reads.map((n) => String(n['Index Cond']));
      throw back;
    });
    await expect(asked).rejects.toBe(back);
    expect(found.length, how).toBeGreaterThan(0);
    return found.map((x) => `${how}${column ? '' : ', all indexes'}: ${x}`);
  };

  it('of a person only the positions of the asked day are read, not those of the whole month', async () => {
    const pairs = Prisma.sql`SELECT t.user_id, t.date AS day, ${storedRuleSql('t')} FROM kpi_daily_facts t
      WHERE t.edition = 'LIVE' AND t.date = ${RPT.before}::date`;
    const sql = gapsSql({ timezone: 'Asia/Kolkata', now: new Date(FIX.now) }, pairs);
    for (const x of await indexConditions(sql, 'location_samples', 'recorded_at')) {
      expect(x).toMatch(/recorded_at >= /);
      expect(x).toMatch(/recorded_at <= /);
    }
  });

  it('RPT-06 looks for customers around a position, not through all of them', async () => {
    const sql = nearSql([{ lat: 19.99, lng: 73.78 }], 150, Prisma.sql`TRUE`);
    for (const x of await indexConditions(sql, 'customers', 'lat', inIndexOrder)) {
      expect(x).toMatch(/lat >= /);
      expect(x).toMatch(/lat <= /);
    }
    // without it PostgreSQL does take another index here: this test would see it
    const plain = await indexConditionsWith('without this organization', sql, 'customers', null);
    expect(plain.join()).not.toMatch(/lat/);
  });

  it('today is calculated when it is asked for, up to now', async () => {
    await attend('P3', FIX.today, ist(FIX.today, '08:00'), null);
    await same('an open day');
    expect(await stored('P3', FIX.today)).toBeNull();
    expect(await lines(FIX.today)).toEqual([`${FIX.today.slice(5)} P3 1 120 NO_DATA`]);
    expect(await lines(FIX.today, ['NO_DATA'])).toHaveLength(1);
    expect(await lines(FIX.today, ['OFFLINE'])).toEqual([]);
    // also when more people than the limit worked today: nothing prepares today before it is over
    const { limits } = h.app.get(TrackingReports);
    const max = limits.liveGaps;
    try {
      limits.liveGaps = 0;
      const r = await run({ period: { from: FIX.today, to: FIX.today }, reason: ['NO_DATA'] }, COLUMNS);
      expect([r.rows.length, r.incomplete, r.totals.reasons]).toEqual([1, undefined, undefined]);
    } finally {
      limits.liveGaps = max;
    }
  });

  it('an alert that ends before it begins, or begins after now, is no time without location and breaks nothing', async () => {
    const day = '2026-12-10';
    await attend('P3', day, ist(day, '09:00'), ist(day, '12:00'));
    const alert = (startedAt: Date, endedAt: Date | null) =>
      h.owner.trackingAlert.create({
        data: { tenantId: org.tenantId, userId: org.p.P3!, kind: 'GPS_OFF', startedAt, endedAt },
      });
    const made = [await alert(ist(day, '10:40'), ist(day, '10:20')), await alert(ist(day, '10:50'), ist(day, '10:50'))];
    const period = { from: day, to: day };
    const columns = ['day', 'person', 'gaps', 'gps_off'];
    const off = async (d = period) => {
      const r = await run({ period: d, userId: org.p.P3 }, columns);
      const file = await reportFile(
        h,
        {
          tenantId: org.tenantId,
          userId: (await h.owner.user.findFirstOrThrow({ where: { email: org.f.T.adminEmail } })).id,
        },
        'RPT-07',
        { columns, filters: { nodeId: org.n.RX, period: d, userId: org.p.P3 } } as object,
        5,
      );
      expect(file.rows).toEqual(r.rows);
      return r.rows.map((x) => x.cells.gps_off);
    };
    await night(['marks']);
    expect(await off()).toEqual(['0']);
    // a proper one beside them still counts
    made.push(await alert(ist(day, '11:00'), ist(day, '11:30')));
    expect(await off()).toEqual(['30']);
    // the clock of a phone runs ahead: checked out and without location later than now
    const { id } = await h.owner.attendanceDay.findFirstOrThrow({
      where: { tenantId: org.tenantId, userId: org.p.P3!, date: D(FIX.today) },
    });
    await h.owner.attendanceDay.update({ where: { id }, data: { checkOutAt: ist(FIX.today, '20:00') } });
    made.push(await alert(ist(FIX.today, '19:00'), null));
    expect(await off({ from: FIX.today, to: FIX.today })).toEqual(['0']);
    await h.owner.attendanceDay.update({ where: { id }, data: { checkOutAt: null } });
    await h.owner.trackingAlert.deleteMany({ where: { id: { in: made.map((x) => x.id) } } });
    await night(['marks']);
  });

  it('a closed week shows the gaps of the living row: the closed one has none', async () => {
    const { p, tenantId } = org;
    const week = { from: RPT.from, to: RPT.to };
    const open = await run({ period: week }, COLUMNS);
    const now = new Date();
    const key = { tenantId, kind: 'WEEK', startDate: D(RPT.from) };
    const was = await h.owner.planningPeriod.findFirst({ where: key as never });
    const period = was
      ? await h.owner.planningPeriod.update({ where: { id: was.id }, data: { status: 'CLOSED', closedAt: now } })
      : await h.owner.planningPeriod.create({
          data: { ...key, endDate: D(RPT.to), status: 'CLOSED', closedAt: now } as never,
        });
    await h.owner.kpiDailyFact.create({
      data: { tenantId, userId: p.P1!, date: D(RPT.mon), edition: 'CLOSED', completedVisits: 1, workingDay: 1 },
    });
    // a closed row can't have any
    await expect(
      h.owner.kpiDailyFact.create({
        data: { tenantId, userId: p.P2!, date: D(RPT.mon), edition: 'CLOSED', trackingGaps: [] },
      }),
    ).rejects.toThrow(/gaps_check/);
    try {
      expect((await run({ period: week }, COLUMNS)).rows).toEqual(open.rows);
      expect((await run({ period: week, reason: ['GPS_OFF'] }, COLUMNS)).rows.map(line)).toEqual([
        '12-14 P1 1 60 GPS_OFF',
      ]);
    } finally {
      await h.owner.planningPeriod.update({
        where: { id: period.id },
        data: { status: was?.status ?? 'OPEN', closedAt: was?.closedAt ?? null } as never,
      });
    }
  });

  it('more days without gaps than can be read in time: the newest are answered, the rest is being prepared', async () => {
    const { limits } = h.app.get(TrackingReports);
    const max = limits.liveGaps;
    const ask = { period: { from: RPT.from, to: RPT.to }, reason: ['NO_DATA'] };
    const whole = await run(ask, COLUMNS);
    expect(whole.rows.map(line).map((x) => x.slice(0, 8))).toEqual(['12-14 P3', '12-15 P1', '12-16 P1', '12-19 P1']);
    expect([whole.incomplete, whole.totals.reasons]).toEqual([undefined, undefined]);
    await forget();
    try {
      // Saturday and Wednesday have one person each; Tuesday is the third
      limits.liveGaps = 2;
      const part = await run(ask, COLUMNS);
      expect(part.rows.map(line).map((x) => x.slice(0, 8))).toEqual(['12-16 P1', '12-19 P1']);
      expect([part.incomplete, part.pagination.total]).toEqual(['BUILDING', 2]);
      expect([part.totals.cells.compliance, part.totals.reasons?.compliance]).toEqual([null, 'BUILDING']);
      // without the filter every row is known, and so are the gaps of the rows that are shown
      const all = await run({ period: ask.period }, COLUMNS);
      expect(all.incomplete).toBeUndefined();
      expect(all.rows.map(line)).toContain('12-14 P1 1 60 GPS_OFF');
      await night(['gaps']);
      expect(await run(ask, COLUMNS)).toMatchObject({ rows: whole.rows, totals: whole.totals });
    } finally {
      limits.liveGaps = max;
    }
  });

  it('a file is made when all its days are stored: until then it waits and never has holes', async () => {
    const { id: userId } = await h.owner.user.findFirstOrThrow({ where: { email: org.f.T.adminEmail } });
    const file = (period: object, reason?: string[]) => {
      const input: object = { columns: COLUMNS, filters: { nodeId: org.n.RX, period, ...(reason ? { reason } : {}) } };
      return reportFile(h, { tenantId: org.tenantId, userId }, 'RPT-07', input, 2);
    };
    const week = { from: RPT.from, to: RPT.to };
    await night(['gaps']);
    const screen = await run({ period: week, reason: ['NO_DATA'] }, COLUMNS);
    const whole = await file(week, ['NO_DATA']);
    expect(whole.rows).toEqual(screen.rows);
    expect(whole.totals).toMatchObject({ count: screen.pagination.total, incomplete: null });
    expect(whole.totals.cells.compliance).toBe(screen.totals.cells.compliance);
    // one day of one person is enough, also where the screen would calculate it in time
    await h.owner.$executeRaw`UPDATE kpi_daily_facts SET tracking_gaps = NULL WHERE tenant_id = ${org.tenantId}::uuid
      AND user_id = ${org.p.P1!}::uuid AND date = ${RPT.mon}::date AND edition = 'LIVE'`;
    expect((await run({ period: week, reason: ['NO_DATA'] }, COLUMNS)).rows).toEqual(screen.rows);
    await expect(file(week, ['NO_DATA'])).rejects.toMatchObject({ code: 'REPORT_BUILDING' });
    // without the filter no row depends on it, and other days do not wait for this one
    expect((await file(week)).rows.length).toBeGreaterThan(whole.rows.length);
    expect((await file({ from: RPT.to, to: RPT.to }, ['NO_DATA'])).rows).toEqual(
      (await run({ period: { from: RPT.to, to: RPT.to }, reason: ['NO_DATA'] }, COLUMNS)).rows,
    );
    // today has no stored gaps before it is over
    await file({ from: FIX.today, to: FIX.today }, ['NO_DATA']);
    await night(['gaps']);
    expect((await file(week, ['NO_DATA'])).rows).toEqual(whole.rows);
  });

  it('the step fills the newest days first, goes on where it stopped, and has nothing to do afterwards', async () => {
    const fill = h.app.get(GapsFill);
    const was = { ...fill.limits };
    const waiting = async () =>
      (await facts({ expectedMinutes: { gt: 0 }, date: { lt: D(FIX.today) } }))
        .filter((f) => f.trackingGaps === null)
        .map((f) => f.date.toISOString().slice(0, 10))
        .sort();
    const all = (await facts({ expectedMinutes: { gt: 0 }, date: { lt: D(FIX.today) } }))
      .map((f) => f.date.toISOString().slice(0, 10))
      .sort();
    await forget();
    try {
      Object.assign(fill.limits, { budgetMs: 0, chunk: 2 });
      expect(await night(['gaps'])).toMatchObject({ gapDaysFilled: 2 });
      expect(await waiting()).toEqual(all.slice(0, -2));
      // the people of a transaction are locked: after `holdMs` it begins no further statement and leaves the rest
      Object.assign(fill.limits, { chunk: 100, slice: 1, holdMs: 0 });
      expect(await night(['gaps'])).toMatchObject({ gapDaysFilled: 1 });
      expect(await waiting()).toEqual(all.slice(0, -3));
      Object.assign(fill.limits, was, { chunk: 2 });
      expect(await night(['gaps'])).toMatchObject({ gapDaysFilled: all.length - 3 });
      expect(await waiting()).toEqual([]);
      expect(await night(['gaps'])).not.toHaveProperty('gapDaysFilled');
    } finally {
      Object.assign(fill.limits, was);
    }
  });

  it('a day that can never be calculated does not stop the days before it, and says so in every run', async () => {
    const fill = h.app.get(GapsFill);
    const was = { ...fill.limits };
    const due = await facts({ expectedMinutes: { gt: 0 }, date: { lt: D(FIX.today) } });
    const bad = due.reduce((x, y) => (y.date > x.date ? y : x));
    const key = { tenantId: org.tenantId, userId: bad.userId, date: bad.date, edition: 'LIVE' };
    const rule = (trackingRule: object) =>
      h.owner.kpiDailyFact.updateMany({ where: key, data: { trackingRule: trackingRule as never } });
    await forget();
    try {
      await rule({ ...(bad.trackingRule as object), intervalSec: 'often' });
      // in one statement with the others, in statements of its own, and again after each transaction
      for (const limits of [{}, { slice: 1 }, { chunk: 2, slice: 2, holdMs: 0 }]) {
        await forget();
        Object.assign(fill.limits, was, limits);
        expect(await night(['gaps']), JSON.stringify(limits)).toMatchObject({
          gapDaysFilled: due.length - 1,
          gapDaysFailed: 1,
        });
        expect((await facts(key)).map((f) => f.trackingGaps)).toEqual([null]);
      }
      expect(await night(['gaps'])).toMatchObject({ gapDaysFailed: 1 });
      await rule(bad.trackingRule as object);
      expect(await night(['gaps'])).toMatchObject({ gapDaysFilled: 1 });
    } finally {
      Object.assign(fill.limits, was);
      await rule(bad.trackingRule as object);
    }
  });

  it('gone is not "no gaps": positions deleted before the gaps were stored, and after', async () => {
    const { tenantId, p } = org;
    const mon = { from: RPT.mon, to: RPT.mon };
    const del = (who: string) =>
      h.owner.locationSample.deleteMany({ where: { tenantId, userId: p[who]!, recordedOn: D(RPT.mon) } });
    // stored in time: they stay, also when the day is calculated again
    await del('P1');
    await h.owner.kpiDirtyMark.create({ data: { tenantId, userId: p.P1!, date: D(RPT.mon), reason: 'test' } });
    await night(['marks']);
    expect(await lines(RPT.mon)).toContain('12-14 P1 1 60 GPS_OFF');
    // not stored in time: nobody knows, and nobody asks again
    await del('P2');
    await h.owner.$executeRaw`UPDATE kpi_daily_facts SET tracking_gaps = NULL
      WHERE tenant_id = ${tenantId}::uuid AND user_id = ${p.P2!}::uuid AND date = ${RPT.mon}::date`;
    await night(['gaps']);
    const [raw] = await h.owner.$queryRaw<{ t: string }[]>`SELECT jsonb_typeof(tracking_gaps) AS t FROM kpi_daily_facts
      WHERE tenant_id = ${tenantId}::uuid AND user_id = ${p.P2!}::uuid AND date = ${RPT.mon}::date AND edition = 'LIVE'`;
    expect(raw!.t).toBe('null');
    expect(await night(['gaps'])).not.toHaveProperty('gapDaysFilled');
    expect(await lines(RPT.mon)).toContain('12-14 P2 (RETENTION) (RETENTION) -');
    const asked = await run({ period: mon, reason: ['NO_DATA'] }, COLUMNS);
    expect(asked.rows.map(line)).toEqual(['12-14 P3 1 540 NO_DATA']);
    expect([asked.incomplete, asked.totals.reasons?.compliance]).toEqual(['RETENTION', 'RETENTION']);
  });

  it('every column of the daily facts is either emptied with the GPS figures or known not to come from positions', async () => {
    const other = [
      ...['tenant_id', 'user_id', 'date', 'edition', 'org_node_id', 'territory_node_id', 'dyn', 'computed_at'],
      ...['working_day', 'attended_days', 'half_days', 'absent_days', 'leave_days', 'late_days', 'early_exit_days'],
      ...['late_minutes', 'worked_minutes', 'worked_off_days', 'planned_visits', 'planned_to_date', 'completed_visits'],
      ...['completed_planned_visits', 'unplanned_visits', 'productive_visits', 'missed_visits', 'pending_visits'],
      ...['carry_forward_count', 'rescheduled_visits', 'reassigned_visits', 'planned_activities', 'activities_done'],
      ...['new_customers', 'tasks_due', 'tasks_closed', 'tasks_on_time', 'approvals_decided', 'approval_minutes'],
      'expense_approved',
      // the place in the structure that a closed week keeps, no position
      ...['org_path', 'territory_path'],
    ];
    const cols = await h.owner.$queryRaw<{ c: string }[]>`
      SELECT attname AS c FROM pg_attribute WHERE attrelid = 'kpi_daily_facts'::regclass AND attnum > 0 AND NOT attisdropped`;
    // a new column fails here: put it into GPS_COLUMNS (src/insights/facts/retention.ts) if it says where somebody was
    expect(cols.map((x) => x.c).sort()).toEqual([...other, ...GPS_COLUMNS].sort());
    // and it is no figure: nobody gets it through a KPI
    expect(MEASURES.map((m) => m.key)).not.toContain('tracking_gaps');
  });
});
