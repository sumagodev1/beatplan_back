import { addDays, type IsoDay } from '../../src/common/dates.js';
import { randomUUID } from 'node:crypto';
import { FigureReader, type Scoped } from '../../src/insights/kpi/figure-reader.js';
import { closureRebuildTree, REPORTING_TREE, TERRITORY_TREE } from '../../src/hierarchy/hierarchy-sql.js';
import { placeOn } from '../../src/insights/reports/report-reader.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { FiguresService } from '../../src/insights/kpi/figures.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const PEOPLE = 300;
/** People of the area without any work: whoever compares everybody with every place reads a million rows */
const IDLE = 1_000;
const DAYS = 30;
/** Nodes below the area; its people stand on the lowest of them */
const TEAMS = 10;
const PLACES = 20;
const TABLES = [
  ...['visits', 'attendance_days', 'location_daily_summaries', 'users', 'tasks', 'leave_requests'],
  ...['hierarchy_nodes', 'hierarchy_closure', 'hierarchy_closure_history', 'node_user_assignments', 'user_roles'],
];
const OWN = `(relname = ANY('{${TABLES.join(',')}}'::text[]) OR relname LIKE 'kpi_daily_facts%')`;

/**
 * One area without statistics, as right after a large import (window 3 of the speed runs: every report of a manager
 * ended in a timeout, with statistics it took 45 to 290 ms). What counts is not the time but what is read: whether a
 * fact, or a person, lies in the area must not read the list of the area again for each of them.
 */
describeDb('Phase 11 — one area without statistics', () => {
  let h: Harness;
  let admin: WebSession;
  let manager: WebSession;
  let area = '';
  let period: { from: IsoDay; to: IsoDay };
  /** All nodes that carry people, one of them moved to the other area within the period */
  let places: string[] = [];
  let tenantId = '';
  let managerId = '';
  const sql = (q: string) => h.owner.$executeRawUnsafe(q);

  beforeAll(async () => {
    h = await createHarness();
    const T = await seedTestTenant(h, 'P11AR');
    const id = `'${T.tenantId}'::uuid`;
    [tenantId, managerId] = [T.tenantId, T.managerId];
    period = { from: addDays(T.today, -DAYS), to: addDays(T.today, -1) };
    await h.owner.tenant.update({ where: { id: T.tenantId }, data: { maxHierarchyLevels: 10 } });
    let above = `n.id = '${T.nodeIds.ORG_REPORTING!.root!}'::uuid`;
    let order = 100;
    for (const [key, per] of [
      ['ARAREA', 2],
      ['ARTEAM', TEAMS],
      ['ARPLACE', PLACES],
    ] as const) {
      const l = await h.owner.hierarchyLevel.create({
        data: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: (order += 10), key, labels: { en: key } },
      });
      await sql(`INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, created_at, updated_at)
        SELECT gen_random_uuid(), ${id}, 'ORG_REPORTING', '${l.id}'::uuid, n.id, '${key}-' || row_number() OVER (ORDER BY n.code, g),
               '${key}', now() - interval '500 days', now()
          FROM hierarchy_nodes n CROSS JOIN generate_series(1, ${per}) g WHERE n.tenant_id = ${id} AND ${above}`);
      above = `n.level_id = '${l.id}'::uuid`;
    }
    await h.app
      .get(PrismaService)
      .withTenant(T.tenantId, (tx) => closureRebuildTree(tx, T.tenantId, 'ORG_REPORTING'), { timeoutMs: 60_000 });
    const tree = `tenant_id = ${id} AND tree_key = 'ORG_REPORTING'`;
    await sql(`DELETE FROM hierarchy_closure_history WHERE ${tree}`);
    await sql(`INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
      SELECT tenant_id, tree_key, ancestor_id, descendant_id, depth, current_date - 500 FROM hierarchy_closure WHERE ${tree}`);
    await sql(`INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
      SELECT gen_random_uuid(), ${id}, 'AR-' || g, 'Person ' || g, '7' || lpad(g::text, 9, '0'), now()
        FROM generate_series(1, ${PEOPLE}) g`);
    await sql(`WITH b AS (SELECT n.id, row_number() OVER (ORDER BY n.code) AS rn FROM hierarchy_nodes n WHERE ${above}),
           u AS (SELECT id, row_number() OVER (ORDER BY employee_code) AS rn FROM users WHERE tenant_id = ${id} AND employee_code LIKE 'AR-%')
      INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
      SELECT gen_random_uuid(), ${id}, 'ORG_REPORTING', b.id, u.id, true, current_date - 500 FROM b JOIN u USING (rn)`);
    const days = `(SELECT a.user_id, a.node_id, d::date AS date, (d::date + time '09:00') AT TIME ZONE 'Asia/Kolkata' AS start
        FROM node_user_assignments a JOIN users u ON u.id = a.user_id AND u.employee_code LIKE 'AR-%'
       CROSS JOIN generate_series('${period.from}'::date, '${period.to}'::date, interval '1 day') d WHERE a.tenant_id = ${id}) x`;
    await sql(`INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, working_day, attended_days, planned_visits,
        planned_to_date, completed_visits, completed_planned_visits, distance_km, half_days, absent_days, leave_days, late_days,
        worked_minutes, expected_minutes, tracked_minutes, dyn)
      SELECT ${id}, user_id, date, 'LIVE', node_id, 1, 1, 2, 2, 2, 2, 5, 0, 0, 0, 1, 480, 540, 500, '{}'::jsonb FROM ${days}
      ON CONFLICT DO NOTHING`);
    await sql(`INSERT INTO attendance_days (id, tenant_id, user_id, date, check_in_at, check_out_at, status_code, status_codes,
        late_minutes, early_exit_minutes, worked_minutes)
      SELECT gen_random_uuid(), ${id}, user_id, date, start, start + interval '9 hours', 'LATE', ARRAY['LATE'], 10, 0, 480 FROM ${days}`);
    await sql(`INSERT INTO location_daily_summaries (id, tenant_id, user_id, date, first_at, last_at, samples, distance_km, stops,
        moving_minutes, idle_minutes, mock_count)
      SELECT gen_random_uuid(), ${id}, user_id, date, start, start + interval '9 hours', 108, 5, '[]'::jsonb, 200, 340, 0 FROM ${days}`);
    await sql(`INSERT INTO leave_requests (id, tenant_id, user_id, type_code, from_date, to_date, days, status, reason, updated_at)
      SELECT gen_random_uuid(), ${id}, user_id, 'CL', date, date, 1, 'APPROVED', 'x', now() FROM ${days} WHERE date = '${period.to}'::date`);
    // the first people by code stand on the first places by code: all of them below one of the two areas
    area = (
      await h.owner.$queryRawUnsafe<{ id: string }[]>(`SELECT c.ancestor_id::text AS id FROM hierarchy_closure c
         JOIN hierarchy_nodes n ON n.id = c.ancestor_id AND n.code LIKE 'ARAREA-%'
         JOIN node_user_assignments a ON a.node_id = c.descendant_id GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`)
    )[0]!.id;
    places = (
      await h.owner.$queryRawUnsafe<
        { id: string }[]
      >(`SELECT DISTINCT a.node_id::text AS id FROM node_user_assignments a
         JOIN users u ON u.id = a.user_id AND u.employee_code LIKE 'AR-%' JOIN hierarchy_closure c ON c.descendant_id = a.node_id
        WHERE c.ancestor_id = '${area}'::uuid ORDER BY 1`)
    ).map((x) => x.id);
    await sql(`WITH u AS (INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
          SELECT gen_random_uuid(), ${id}, 'ID-' || g, 'Idle ' || g, '6' || lpad(g::text, 9, '0'), now()
            FROM generate_series(1, ${IDLE}) g RETURNING id)
      INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
      SELECT gen_random_uuid(), ${id}, 'ORG_REPORTING', ('{${places.slice(4).join(',')}}'::uuid[])[1 + (row_number() OVER ()) % ${places.length - 4}],
             u.id, true, current_date - 500 FROM u`);
    for (const x of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
      await sql(`DELETE FROM ${x} WHERE tenant_id = ${id}`);
    // ten days after the beginning this place moved from its area directly below the other one
    const [moved, day] = [places[0]!, addDays(period.from, 10)];
    await sql(`UPDATE hierarchy_closure_history h SET valid_to = '${day}'::date FROM hierarchy_nodes n
      WHERE h.descendant_id = '${moved}'::uuid AND n.id = h.ancestor_id AND (n.code LIKE 'ARAREA-%' OR n.code LIKE 'ARTEAM-%')`);
    await sql(`INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
      SELECT ${id}, 'ORG_REPORTING', n.id, '${moved}'::uuid, 1, '${day}'::date FROM hierarchy_nodes n
       WHERE n.tenant_id = ${id} AND n.code LIKE 'ARAREA-%' AND n.id <> '${area}'::uuid`);
    // two people change their own place in the period: one goes to the other area, one has none from then on
    const own = await h.owner.nodeUserAssignment.findMany({
      where: {
        tenantId: T.tenantId,
        nodeId: { in: places.slice(2, 4) },
        isPrimary: true,
      },
      orderBy: { nodeId: 'asc' },
    });
    expect(own).toHaveLength(2);
    await h.owner.nodeUserAssignment.updateMany({
      where: { id: { in: own.map((x) => x.id) } },
      data: { effectiveTo: new Date(addDays(period.from, 14)) },
    });
    const elsewhere = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId, code: { startsWith: 'ARAREA-' }, id: { not: area } },
    });
    await h.owner.nodeUserAssignment.create({
      data: {
        ...{
          tenantId: T.tenantId,
          treeKey: 'ORG_REPORTING',
          nodeId: elsewhere.id,
          userId: own[0]!.userId,
          isPrimary: true,
        },
        effectiveFrom: new Date(addDays(period.from, 15)),
      },
    });
    await h.owner.nodeUserAssignment.updateMany({
      where: { tenantId: T.tenantId, userId: T.managerId },
      data: { isPrimary: false },
    });
    await h.owner.nodeUserAssignment.create({
      data: {
        ...{ tenantId: T.tenantId, treeKey: 'ORG_REPORTING', nodeId: area, userId: T.managerId, isPrimary: true },
        effectiveFrom: new Date('2025-01-01'),
      },
    });
    const { mobile } = await h.owner.user.findUniqueOrThrow({ where: { id: T.managerId } });
    admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, T.code, mobile, DEMO_PASSWORD);
    // statistics of everything the reports read are gone, and nobody makes new ones meanwhile
    for (const t of TABLES) await sql(`ALTER TABLE ${t} SET (autovacuum_enabled = off)`);
    await sql(`DELETE FROM pg_statistic WHERE starelid IN (SELECT oid FROM pg_class WHERE ${OWN})`);
    await sql(`UPDATE pg_class SET reltuples = -1, relpages = 0 WHERE relkind = 'r' AND ${OWN}`);
  }, 300_000);
  afterAll(async () => {
    for (const t of TABLES) await h?.owner.$executeRawUnsafe(`ALTER TABLE ${t} RESET (autovacuum_enabled)`);
    await h?.owner.$executeRawUnsafe('ANALYZE');
    await h?.close();
  }, 120_000);

  /**
   * Rows that were read so far, every repetition counted: of the tree's history, of the records of the days, and of the
   * people's places.
   */
  type Read = { tree: number; days: number; places: number };
  const read = async (): Promise<Read> => {
    // a connection hands in its counts with the first transaction that ends a second after the last time
    await new Promise((done) => setTimeout(done, 1_100));
    const prisma = h.app.get(PrismaService);
    const { tenantId } = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: area } });
    await Promise.all(
      Array.from({ length: 20 }, () => prisma.withTenant(tenantId, (tx) => tx.$executeRaw`SELECT pg_sleep(0.1)`)),
    );
    const [r] = await h.owner.$queryRaw<Read[]>`
      SELECT (sum(x.n) FILTER (WHERE x.name = 'hierarchy_closure_history'))::float8 AS tree,
             (sum(x.n) FILTER (WHERE x.name = 'node_user_assignments'))::float8 AS places,
             (sum(x.n) FILTER (WHERE x.name IN ('location_daily_summaries', 'attendance_days')))::float8 AS days
        FROM (SELECT t.relname AS name, t.seq_tup_read
                     + (SELECT sum(i.idx_tup_read) FROM pg_stat_user_indexes i WHERE i.relid = t.relid) AS n
                FROM pg_stat_user_tables t
               WHERE t.relname IN ('hierarchy_closure_history', 'location_daily_summaries', 'attendance_days',
                                   'node_user_assignments')) x`;
    return r!;
  };
  it('the list gives the rows of the history itself: a large tree, a place that moved, a limit in depth, and nobody', async () => {
    const reader = h.app.get(FigureReader);
    const today = addDays(period.to, 1);
    const node = (id: string): Scoped => ({
      subject: { kind: 'NODE', treeKey: 'ORG_REPORTING', id },
      filters: {},
      limit: null,
    });
    const top = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId, treeKey: 'ORG_REPORTING', parentId: null, deletedAt: null },
    });
    const other = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { tenantId, code: { startsWith: 'ARAREA-' }, id: { not: area } },
    });
    const limited = (actorId: string, maxDepth: number): Scoped => ({
      subject: { kind: 'ORG' },
      filters: {},
      limit: { treeKey: 'ORG_REPORTING', actorId, maxDepth },
    });
    const nobody = randomUUID();
    const scopes: [string, Scoped][] = [
      ['the whole tree', node(top.id)],
      ['the area it left', node(area)],
      ['the area it came to', node(other.id)],
      ['the place that moved', node(places[0]!)],
      ['its own depth', limited(managerId, 1)],
      ['everything below', limited(managerId, 1000)],
      ['a node without any row', node(nobody)],
      ['a viewer without a place', limited(nobody, 1000)],
    ];
    // somebody who stands on the top node, today and in the whole period
    const chief = await h.owner.user.findFirstOrThrow({ where: { tenantId, employeeCode: 'ID-1' } });
    await h.owner.nodeUserAssignment.create({
      data: {
        ...{ tenantId, treeKey: 'ORG_REPORTING', nodeId: top.id, userId: chief.id, isPrimary: false },
        effectiveFrom: new Date('2025-01-01'),
      },
    });
    scopes.push(
      ['everything below the top', limited(chief.id, 1000)],
      ['one level below the top', limited(chief.id, 1)],
    );
    const seen: Record<string, number> = {};
    /** By the place of the person on the day, as the rows of a report ask it, instead of the place that a fact keeps */
    const byPerson: Record<string, number> = {};
    /** Scopes whose list was left out, because it would hold every node of the tree */
    const unlisted = new Set<string>();
    const compare = async (tx: Tx) => {
      unlisted.clear();
      await tx.$executeRaw`SET LOCAL enable_nestloop = off`;
      // the days that are read: all of them, a part, and none of those that are asked for
      for (const [from, to] of [
        [period.from, period.to],
        [addDays(period.from, 12), addDays(period.from, 15)],
        [addDays(period.to, 5), addDays(period.to, 9)],
      ] as const)
        for (const [name, s] of scopes) {
          const rows = async (x: Scoped) =>
            (
              await tx.$queryRaw<{ n: number; sum: string | null }[]>`
                SELECT count(*)::int AS n, md5(string_agg(f.user_id::text || f.date, ',' ORDER BY f.user_id, f.date)) AS sum
                  FROM kpi_daily_facts f WHERE f.edition = 'LIVE'
                   AND f.date BETWEEN ${period.from}::date AND ${period.to}::date AND ${reader.dailyWithin(x, today, 'LIVE')}`
            )[0]!;
          const people = async (x: Scoped) => {
            const f = { user: Prisma.sql`f.user_id`, day: Prisma.sql`f.day` };
            const places = { org: placeOn('f', REPORTING_TREE), territory: placeOn('f', TERRITORY_TREE) };
            const inside = reader.within(x, today, { ...f, ...places, lookedUp: [REPORTING_TREE, TERRITORY_TREE] });
            return (
              await tx.$queryRaw<{ n: number; sum: string | null }[]>`
                SELECT count(*)::int AS n, md5(string_agg(f.user_id::text || f.day, ',' ORDER BY f.user_id, f.day)) AS sum
                  FROM (SELECT t.user_id, t.date AS day FROM kpi_daily_facts t WHERE t.edition = 'LIVE'
                           AND t.date BETWEEN ${period.from}::date AND ${period.to}::date) f WHERE ${inside}`
            )[0]!;
          };
          const known = await reader.withAreas(tx, s, from, to, today, { people: true });
          const same = await people(s);
          expect(await people(known), `${name}, people read for ${from}..${to}`).toEqual(same);
          byPerson[name] = same.n;
          const listed = await reader.withAreas(tx, s, from, to, today);
          expect(listed.areas?.size, name).toBe(1);
          for (const a of [...listed.areas!.values(), ...known.areas!.values()])
            if (a.ever === null) unlisted.add(name);
          const want = await rows(s);
          expect(await rows(listed), `${name}, read for ${from}..${to}`).toEqual(want);
          seen[name] = want.n;
        }
    };
    const prisma = h.app.get(PrismaService);
    const inOneState = () =>
      prisma.withTenant(tenantId, compare, { isolationLevel: 'RepeatableRead', timeoutMs: 60_000 });
    await inOneState();
    expect([...unlisted].sort()).toEqual(['everything below the top', 'the whole tree']);
    // a node that is not below the top, or could come in between: then the list is needed
    const { id: _id, metadata: _metadata, labels: _labels, boundary: _boundary, ...copy } = top;
    const second = await h.owner.hierarchyNode.create({ data: { ...copy, code: 'AR-SECOND-TOP' } });
    await inOneState();
    expect([...unlisted]).toEqual([]);
    await h.owner.hierarchyNode.delete({ where: { id: second.id } });
    await prisma.withTenant(tenantId, compare, { timeoutMs: 60_000 });
    expect([...unlisted]).toEqual([]);
    expect(seen['everything below the top']).toBe(seen['the whole tree']);
    // the people stand three levels below
    expect(seen['one level below the top']).toBeLessThan(PEOPLE);
    expect(seen['the whole tree']).toBeGreaterThanOrEqual(PEOPLE * DAYS);
    expect(seen['the area it came to']).toBeGreaterThan(0);
    expect(seen['the area it left']! + seen['the area it came to']!).toBe(PEOPLE * DAYS);
    expect(seen['everything below']).toBe(seen['the area it left']);
    expect([seen['a node without any row'], seen['a viewer without a place']]).toEqual([0, 0]);
    // the last 15 days of both people who left are gone from the area; one of them has them in the other one
    expect(byPerson['the area it left']).toBe(seen['the area it left']! - 30);
    expect(byPerson['the area it came to']).toBe(seen['the area it came to']! + 15);
    expect(byPerson['everything below']).toBe(byPerson['the area it left']);
    // who has no place belongs to nobody, not even to the top node
    expect(byPerson['the whole tree']).toBe(seen['the whole tree']! - 15);
    expect(byPerson['everything below the top']).toBe(byPerson['the whole tree']);
    expect([byPerson['a node without any row'], byPerson['a viewer without a place']]).toEqual([0, 0]);
  }, 120_000);

  it('people of a tree younger than the period, with nodes and places that change, are known by their span of days', async () => {
    const [today, from] = [addDays(period.to, 1), period.from];
    const day = (n: number) => addDays(from, n);
    const {
      id: _id,
      metadata: _metadata,
      labels: _labels,
      boundary: _boundary,
      ...copy
    } = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: area } });
    const young = (await h.owner.hierarchyNode.create({ data: { ...copy, code: 'AR-YOUNG' } })).id;
    const history = (node: string, begin: IsoDay, end: IsoDay | null = null) =>
      sql(`
      INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from, valid_to)
      VALUES ('${tenantId}', 'ORG_REPORTING', '${young}', '${node}', 1, '${begin}', ${end ? `'${end}'` : 'NULL'})`);
    const guests: string[] = [];
    const elsewhere = (
      await h.owner.hierarchyNode.findFirstOrThrow({
        where: { tenantId, code: { startsWith: 'ARAREA-' }, id: { not: area } },
      })
    ).id;
    /** A person with these places, each on places[at] or, for -1, outside this tree */
    const guest = async (...stays: [at: number, begin: IsoDay, end: IsoDay | null][]) => {
      const mobile = `51${String(guests.length).padStart(8, '0')}`;
      const u = await h.owner.user.create({
        data: { tenantId, employeeCode: `GU-${guests.length}`, name: 'Guest', mobile },
      });
      guests.push(u.id);
      for (const [at, begin, end] of stays)
        await h.owner.nodeUserAssignment.create({
          data: {
            ...{
              tenantId,
              treeKey: 'ORG_REPORTING',
              nodeId: at < 0 ? elsewhere : places[at]!,
              userId: u.id,
              isPrimary: true,
            },
            ...{ effectiveFrom: new Date(begin), effectiveTo: end ? new Date(end) : null },
          },
        });
      return u.id;
    };
    try {
      for (const [i, node] of places.entries())
        if (i === 0) {
          // told in two pieces without a break, and one that ended on the day it began
          for (const [begin, end] of [
            [day(3), day(10)],
            [day(10), null],
            [day(20), day(20)],
          ] as const)
            await history(node, begin, end);
        } else if (i === 1) {
          // not below it for some days in between
          await history(node, day(-20), day(5));
          await history(node, day(9));
        } else if (i === 2) await history(node, day(-20), day(-3));
        else if (i !== 20 && i < 30) await history(node, day(i));
        else await history(node, day(3));
      const [whole, begins, ends, moved, inverted, broken, past, twice, before, after] = [
        await guest([20, day(-100), null]),
        await guest([20, day(8), null]),
        await guest([20, day(-100), day(12)]),
        await guest([20, day(-100), day(12)], [5, day(13), null]),
        await guest([20, day(-100), null], [5, day(9), day(8)]),
        await guest([1, day(-100), null]),
        await guest([2, day(-100), null]),
        // left and came back; there only before the period; only after it
        await guest([20, day(-100), day(7)], [-1, day(8), day(14)], [20, day(15), null]),
        await guest([1, day(-100), day(-2)], [-1, day(-1), null]),
        await guest([-1, day(-100), period.to], [20, today, null]),
      ];
      const reader = h.app.get(FigureReader);
      const scope: Scoped = {
        subject: { kind: 'NODE', treeKey: 'ORG_REPORTING', id: young },
        filters: {},
        limit: null,
      };
      await h.app.get(PrismaService).withTenant(
        tenantId,
        async (tx) => {
          const read = async (s: Scoped) => {
            const inside = reader.within(s, today, {
              ...{ user: Prisma.sql`f.user_id`, day: Prisma.sql`f.day`, lookedUp: [REPORTING_TREE] },
              ...{ org: placeOn('f', REPORTING_TREE), territory: placeOn('f', TERRITORY_TREE) },
            });
            // also days before and after the ones that were read
            return tx.$queryRaw<{ id: string; days: string }[]>`
              SELECT f.user_id::text AS id, string_agg((f.day - ${from}::date)::text, ',' ORDER BY f.day) AS days
                FROM (SELECT u.user_id, ${day(-4)}::date + g AS day FROM generate_series(0, ${DAYS + 5}) g
                       CROSS JOIN (SELECT DISTINCT a.user_id FROM node_user_assignments a) u) f
               WHERE ${inside} GROUP BY 1 ORDER BY 1`;
          };
          const known = await reader.withAreas(tx, scope, from, period.to, today, { people: true });
          const want = await read(scope);
          expect(await read(known)).toEqual(want);
          expect(want.length).toBeGreaterThan(PEOPLE / 2);
          const of = (id: string) =>
            want
              .find((x) => x.id === id)
              ?.days.split(',')
              .map(Number) ?? [];
          expect([of(whole)[0], of(begins)[0], of(ends).at(-1), of(moved)[0], of(moved).at(-1)]).toEqual([
            3, 8, 12, 3, 31,
          ]);
          expect(of(inverted)).toEqual(of(whole));
          expect(of(broken)).toEqual(expect.arrayContaining([-4, 4, 9]));
          expect(of(broken)).not.toContain(6);
          expect(of(past)).toEqual([-4]);
          expect(of(twice)).toEqual([3, 4, 5, 6, 7, ...Array.from({ length: 17 }, (_, i) => 15 + i)]);
          expect(of(before)).toEqual([-4, -3, -2]);
          expect(of(after)).toEqual([30, 31]);
          const { spans, byDay } = [...known.areas!.values()][0]!.people!;
          // most people have the same one
          expect(spans[0]).toMatchObject({ from: day(3), to: period.to });
          expect(spans[0]!.users).toEqual(expect.arrayContaining([whole, inverted]));
          expect(spans[0]!.users.length).toBeGreaterThan(want.length / 2);
          // nobody has to be looked up, however often they changed their place
          expect(byDay).toEqual([]);
          const spansOf = (id: string) => spans.filter((x) => x.users.includes(id)).map((x) => [x.from, x.to]);
          expect([spansOf(moved), spansOf(twice).sort()]).toEqual([
            [[day(3), period.to]],
            [
              [day(3), day(7)],
              [day(15), period.to],
            ],
          ]);
          expect(spansOf(broken).sort()).toEqual([
            [from, day(4)],
            [day(9), period.to],
          ]);
          expect(spans.length).toBeGreaterThan(25);
          // more spans than are told apart: the people of the rarer ones are looked up, with the same answer
          const [key, read1] = [...known.areas!][0]!;
          const people = { spans: spans.slice(0, 5), byDay: [...new Set(spans.slice(5).flatMap((x) => x.users))] };
          expect(people.byDay).toEqual(expect.arrayContaining([broken, twice]));
          expect(await read({ ...known, areas: new Map([[key, { ...read1, people }]]) })).toEqual(want);
          for (const id of [past, before, after])
            expect([...byDay, ...spans.flatMap((x) => x.users)]).not.toContain(id);
        },
        { isolationLevel: 'RepeatableRead', timeoutMs: 60_000 },
      );
    } finally {
      await h.owner.nodeUserAssignment.deleteMany({ where: { userId: { in: guests } } });
      await h.owner.user.deleteMany({ where: { id: { in: guests } } });
      await sql(`DELETE FROM hierarchy_closure_history WHERE ancestor_id = '${young}'::uuid`);
      await h.owner.hierarchyNode.delete({ where: { id: young } });
    }
  }, 120_000);

  /**
   * One request may read the whole tree, and all days of everybody, for each of its statements; but not the area for each
   * fact or person, nor the records or the places of everybody for each row.
   */
  const LIMIT = 100_000;
  const costs = async (ask: () => Promise<{ status: number; body: { data?: unknown } }>, name: string) => {
    const before = await read();
    const r = await ask();
    expect(r.status, `${name}: ${JSON.stringify(r.body).slice(0, 300)}`).toBe(200);
    const after = await read();
    for (const k of ['tree', 'days', 'places'] as const)
      expect(after[k] - before[k], `${name}: rows read of the ${k}`).toBeLessThan(LIMIT);
    return r.body.data;
  };

  const run = (s: WebSession, code: string, filters: object) => async () =>
    h
      .http()
      .post(`/api/v1/reports/${code}/run`)
      .set(s.headers)
      .send({ filters: { period, ...filters } });

  it.each(['RPT-01', 'RPT-02', 'RPT-03', 'RPT-04', 'RPT-05', 'RPT-06', 'RPT-07'])(
    '%s: a manager with one area, and the organization narrowed to it',
    async (code) => {
      type Answer = { rows: unknown[]; pagination: { total: number } };
      const mine = (await costs(run(manager, code, {}), `${code} manager`)) as Answer;
      const asked = (await costs(run(admin, code, { nodeId: area }), `${code} area`)) as Answer;
      expect(mine.rows.length).toBeGreaterThan(0);
      expect(asked.pagination.total).toBeGreaterThanOrEqual(PEOPLE / 2);
    },
    120_000,
  );

  it('a node made between the plan of a report and its answer belongs to the answer', async () => {
    const figures = h.app.get<unknown, { refresh(plan: unknown): Promise<void> }>(FiguresService);
    const total = async () => {
      const r = await run(admin, 'RPT-05', { nodeId: area })();
      expect(r.status).toBe(200);
      return (r.body as { data: { pagination: { total: number } } }).data.pagination.total;
    };
    const before = await total();
    // a person of the other area, on a place that never moved
    const [guest] = await h.owner.$queryRaw<{ id: string }[]>`
      SELECT a.user_id::text AS id FROM node_user_assignments a JOIN users u ON u.id = a.user_id AND u.employee_code LIKE 'AR-%'
        JOIN hierarchy_nodes n ON n.id = a.node_id AND n.code LIKE 'ARPLACE-%'
       WHERE a.tenant_id = ${tenantId}::uuid AND a.effective_to IS NULL AND a.node_id <> ALL(${places}::uuid[]) LIMIT 1`;
    const above = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: area } });
    const { id: _id, metadata: _metadata, labels: _labels, boundary: _boundary, ...copy } = above;
    const refresh = figures.refresh.bind(figures);
    const spy = vi.spyOn(figures, 'refresh').mockImplementationOnce(async (plan) => {
      await refresh(plan);
      const made = await h.owner.hierarchyNode.create({ data: { ...copy, parentId: area, code: 'AR-NEW' } });
      for (const [ancestor, depth] of [
        [made.id, 0],
        [area, 1],
      ] as const)
        await h.owner.$executeRaw`
          INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
          VALUES (${tenantId}::uuid, 'ORG_REPORTING', ${ancestor}::uuid, ${made.id}::uuid, ${depth}, ${period.from}::date)`;
      await h.owner.nodeUserAssignment.updateMany({
        where: { tenantId, userId: guest!.id },
        data: { nodeId: made.id },
      });
    });
    try {
      expect(await total()).toBe(before + DAYS);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await total()).toBe(before + DAYS);
  }, 60_000);

  it('the calendar and the map of the area', async () => {
    const get = (path: string, query: object) => async () =>
      h
        .http()
        .get(`/api/v1/insights/${path}`)
        .query({ nodeId: area, ...query })
        .set(admin.headers);
    await costs(get('calendar', { from: addDays(period.to, -6), to: addDays(period.to, 6) }), 'calendar');
    await costs(get('map', { date: period.to }), 'map');
  }, 120_000);
});
