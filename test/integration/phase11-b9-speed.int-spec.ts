import { addDays, type IsoDay } from '../../src/common/dates.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { dueWithinSql } from '../../src/insights/calendar/calendar-layers.js';
import { CalendarService } from '../../src/insights/calendar/calendar.service.js';
import { FigureReader, type Scoped } from '../../src/insights/kpi/figure-reader.js';
import type { FigureContext } from '../../src/insights/kpi/figures.service.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../src/hierarchy/hierarchy-sql.js';
import type { Tx } from '../../src/prisma/prisma.service.js';
import { addFixViewer, fixId, FIX } from '../fixtures/kpi-fix.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const ALL = ['portal.org.access', 'portal.mobile.access'];
const VIEW = ['visit.record.view', 'customer.record.view', 'plan.record.view', 'task.record.view', 'att.record.view'];
const MEASURES = ['planned_visits', 'completed_visits', 'pending_visits', 'tasks_due', 'leave_days', 'attended_days'];
const MEASURE_PARTS = ['carry_forward_count', 'missed_visits'];

type Run = (
  tx: Tx,
  c: FigureContext,
  who: (user: Prisma.Sql) => Prisma.Sql,
  open: (user: Prisma.Sql) => Prisma.Sql,
  scoped: Scoped,
) => Promise<void>;
/** The private parts of the service this comparison reaches. */
type Inner = {
  taskPlan(
    auth: unknown,
    authz: unknown,
    modules: unknown,
    subject: unknown,
    from: IsoDay,
    to: IsoDay,
    run: Run,
  ): Promise<void>;
  tasksAhead(...a: unknown[]): Promise<{ days: Map<IsoDay, number>; hidden: boolean }>;
  tasksAheadPeople(...a: unknown[]): Promise<unknown>;
};

/** The subject's condition before the speed review (4388706), word for word: each person's place looked up per row. */
function formerWhere(reader: FigureReader, scoped: Scoped, c: FigureContext) {
  const placed = (tree: string, user: Prisma.Sql) => Prisma.sql`(SELECT a.node_id FROM node_user_assignments a
     WHERE a.user_id = ${user} AND a.tree_key = ${tree} AND a.is_primary AND a.effective_from <= ${c.today}::date
       AND (a.effective_to IS NULL OR a.effective_to >= ${c.today}::date)
     ORDER BY a.effective_from DESC, a.created_at DESC LIMIT 1)`;
  return (user: Prisma.Sql) =>
    reader.within(scoped, c.today, {
      user,
      org: placed(REPORTING_TREE, user),
      territory: placed(TERRITORY_TREE, user),
      day: Prisma.sql`${c.today}::date`,
    });
}

/** The query of the tasks before the speed review (4388706), word for word: the subject's condition on every task. */
function formerTasksSql(c: FigureContext, from: IsoDay, to: IsoDay, who: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    WITH st AS MATERIALIZED (
      SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
       WHERE wd.key = 'task' AND s ->> 'category' = 'CANCELLED')
    SELECT t.assignee_user_id::text AS user_id, (t.due_at AT TIME ZONE ${c.timezone})::date::text AS date, count(*)::int AS n
      FROM tasks t
     WHERE t.deleted_at IS NULL AND ${who}
       AND ${dueWithinSql(Prisma.sql`t.due_at`, from, to, c.timezone)}
       AND NOT EXISTS (SELECT 1 FROM st WHERE st.version = t.workflow_version AND st.code = t.status)
     GROUP BY 1, 2`;
}

/**
 * Review of the speed of B9 (a24b0e4d3719ed4d7's times): the tasks from today on read the subject's people as sets
 * once per statement (FigureReader.personWithin) instead of looking up each task's place. The answers stay equal: each
 * new answer is compared with the former query, run with the same plan in the same test (calendar cells, hiddenPeople,
 * the people of a node's cell), for the organization, a node, a manager with a scope, one with a depth, a person, and
 * with tasks of a person without a placement, cancelled or deleted, and around midnight in the
 * organization's time zone.
 */
describeDb('Phase 11 B9 — speed review: tasks from today on stay equal', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  let inner: Inner;
  const S: Record<string, WebSession> = {};
  let nowhere = '';
  const TO = addDays(FIX.today, 3);

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'SPB9');
    for (const m of [...MEASURES, ...MEASURE_PARTS])
      await o.kpi(`cal_${m}`, 'COUNT', [
        { formula: { kind: 'SUM', numerator: { [m]: 1 }, scale: 1 }, from: '2026-01-01' },
      ]);
    admin = await o.start();
    inner = h.app.get<CalendarService, Inner>(CalendarService);

    // a person without any placement, and managers with a scope
    nowhere = await addFixViewer(h, o.f, { name: 'nowhere', mobile: '9100008800', places: [], grants: [] });
    const N = [['ORG_REPORTING', o.f.nodes.north]] as [string, string][];
    await addFixViewer(h, o.f, {
      name: 'north-mgr',
      mobile: '9100008801',
      places: N,
      grants: [{ scope: 'REPORTING_SUBTREE', keys: [...ALL, ...VIEW] }],
    });
    S.north = await webLogin(h, o.f.T.code, '9100008801', DEMO_PASSWORD);
    await addFixViewer(h, o.f, {
      name: 'terr-mgr',
      mobile: '9100008802',
      places: [['TERRITORY', o.f.nodes.t1]],
      grants: [{ scope: 'TERRITORY_SUBTREE', keys: ['portal.org.access', ...VIEW] }],
    });
    S.terr = await webLogin(h, o.f.T.code, '9100008802', DEMO_PASSWORD);
    await addFixViewer(h, o.f, {
      name: 'shallow',
      mobile: '9100008803',
      places: [['ORG_REPORTING', o.f.nodes.root]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys: [...ALL, ...VIEW], depth: 1 }],
    });
    S.shallow = await webLogin(h, o.f.T.code, '9100008803', DEMO_PASSWORD);

    const tw = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: o.tenantId, key: 'task', isPublished: true },
    });
    const states = (tw.definition as { states: { code: string; category: string }[] }).states;
    const state = (cat: string) => states.find((s) => s.category === cat)!.code;
    const people = [...Object.values(o.f.users), ...Object.values(o.p), nowhere];
    let n = 0;
    const task = (assignee: string, at: string, cat = 'OPEN', deleted = false) =>
      h.owner.task.create({
        data: {
          tenantId: o.tenantId,
          batchId: fixId(o.f.T.code, 'speed.batch'),
          title: `speed ${n++}`,
          categoryCode: 'GENERAL',
          dueAt: new Date(at),
          assigneeUserId: assignee,
          status: state(cat),
          workflowVersion: tw.version,
          ...(deleted ? { deletedAt: new Date(`${FIX.today}T01:00:00Z`) } : {}),
        },
      });
    for (const [i, p] of people.entries())
      for (let d = 0; d <= 4; d++) {
        const day = addDays(FIX.today, d - 1);
        // Kolkata is 5:30 ahead: 18:29Z is 23:59 of that day, 18:31Z already the next one
        await task(p, `${day}T${['06:00', '18:29', '18:31', '12:00'][(i + d) % 4]}:00Z`);
        if ((i + d) % 3 === 0) await task(p, `${day}T09:00:00Z`, 'CANCELLED');
        if ((i + d) % 5 === 0) await task(p, `${day}T10:00:00Z`, 'OPEN', true);
      }
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  /**
   * The calendar asked over HTTP. Its tasks step is run as it is, and then the former query with the same arguments,
   * inside the same request (the scopes of the figures come from the request's context).
   */
  const calendar = async (s: WebSession, q: Record<string, string>) => {
    const real = inner.tasksAhead.bind(inner);
    let now: Awaited<ReturnType<Inner['tasksAhead']>> | null = null;
    let before: Awaited<ReturnType<typeof formerAhead>> | null = null;
    const spy = vi.spyOn(inner, 'tasksAhead').mockImplementation(async (...a: unknown[]) => {
      now = await real(...a);
      before = await formerAhead(a);
      return now;
    });
    try {
      const r = await h
        .http()
        .get('/api/v1/insights/calendar')
        .query({ from: FIX.from, to: TO, ...q })
        .set(s.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      return {
        body: r.body.data as {
          hiddenPeople?: true;
          days: { date: string; cells: { layer: string; count: string | null }[] }[];
        },
        now: now!,
        before: before!,
      };
    } finally {
      spy.mockRestore();
    }
  };

  /** The former tasksAhead, with the same plan and arguments. */
  const formerAhead = async (args: unknown[]) => {
    const [auth, authz, modules, subject, from, to, today] = args as [
      unknown,
      unknown,
      unknown,
      unknown,
      IsoDay,
      IsoDay,
      IsoDay,
    ];
    const out = { days: new Map<IsoDay, number>(), hidden: false };
    const start = from > today ? from : today;
    if (start > to) return out;
    await inner.taskPlan(auth, authz, modules, subject, from, to, async (tx, c, _who, open, scoped) => {
      const where = formerWhere(h.app.get(FigureReader), scoped, c);
      const rows = await tx.$queryRaw<{ date: IsoDay; n: number; open: boolean }[]>`
        SELECT x.date, x.n, ${open(Prisma.sql`x.user_id::uuid`)} AS open
          FROM (${formerTasksSql(c, start, to, where(Prisma.sql`t.assignee_user_id`))}) x`;
      for (const r of rows) {
        out.days.set(r.date, (out.days.get(r.date) ?? 0) + r.n);
        if (!r.open) out.hidden = true;
      }
    });
    return out;
  };

  const CASES: [who: string, query: Record<string, string>][] = [
    ['admin', { nodeId: '' }],
    ['admin', { nodeId: 'north' }],
    ['admin', { nodeId: 'south' }],
    ['admin', { nodeId: 't1' }],
    ['admin', { userId: 'A' }],
    ['admin', { userId: 'nowhere' }],
    ['north', { nodeId: 'north' }],
    ['north', { userId: 'B' }],
    ['terr', { nodeId: 't1' }],
    ['shallow', { nodeId: '' }],
    ['shallow', { nodeId: 'north' }],
  ];
  const queryOf = (q: Record<string, string>): Record<string, string> => {
    if ('nodeId' in q) return { nodeId: q.nodeId ? o.f.nodes[q.nodeId as keyof typeof o.f.nodes] : o.f.nodes.root };
    const u = q.userId === 'nowhere' ? nowhere : o.f.users[q.userId as keyof typeof o.f.users];
    return { userId: u };
  };

  it.each(CASES)('%s %j: the cells of tasks and hiddenPeople equal the former query', async (who, q) => {
    const s = who === 'admin' ? admin : S[who]!;
    const { body, now, before } = await calendar(s, queryOf(q));
    expect([...now.days].sort()).toEqual([...before.days].sort());
    expect(now.hidden).toBe(before.hidden);
    // and the answer shows them: every day from today on
    for (let d = FIX.today; d <= TO; d = addDays(d, 1)) {
      const cell = body.days.find((x) => x.date === d)!.cells.find((x) => x.layer === 'tasks')!;
      expect(cell.count).toBe(String(before.days.get(d) ?? 0));
    }
    // the data of this test are not empty where the subject has people
    if (who === 'admin' && 'nodeId' in q && !q.nodeId) expect([...before.days.values()].some((x) => x > 0)).toBe(true);
  });

  it('a person without a placement counts in their own calendar and in no node', async () => {
    const own = await calendar(admin, { userId: nowhere });
    expect([...own.now.days.values()].reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    const root = await calendar(admin, { nodeId: o.f.nodes.root });
    expect([...root.now.days].sort()).toEqual([...root.before.days].sort());
  });

  it.each([
    ['admin', 'north', 0],
    ['admin', 'root', 1],
    ['north', 'north', 0],
    ['shallow', 'root', 2],
    ['terr', 't1', 1],
  ] as const)('%s: the people of a node cell (%s, today + %i) equal the former query', async (who, node, plus) => {
    const s = who === 'admin' ? admin : S[who]!;
    const nodeId = o.f.nodes[node as keyof typeof o.f.nodes];
    const date = addDays(FIX.today, plus);
    let rows: { user_id: string; n: number; open: boolean }[] = [];
    const real = inner.tasksAheadPeople.bind(inner);
    // the former query in the same request, with the same arguments
    const spy = vi.spyOn(inner, 'tasksAheadPeople').mockImplementation(async (...a: unknown[]) => {
      const answer = await real(...a);
      const [auth, authz, modules, , subject] = a;
      await inner.taskPlan(auth, authz, modules, subject, date, date, async (tx, c, _who, open, scoped) => {
        const where = formerWhere(h.app.get(FigureReader), scoped, c);
        rows = await tx.$queryRaw`
          SELECT u.id::text AS user_id, COALESCE(x.n, 0)::int AS n, ${open(Prisma.sql`u.id`)} AS open
            FROM users u
            LEFT JOIN (${formerTasksSql(c, date, date, where(Prisma.sql`t.assignee_user_id`))}) x
              ON x.user_id::uuid = u.id
           WHERE (x.n IS NOT NULL OR (u.status = 'ACTIVE' AND ${where(Prisma.sql`u.id`)}))
           ORDER BY u.full_name, u.id`;
      });
      return answer;
    });
    let body: {
      rows: { user: { id: string }; count: string }[];
      total: { count: string };
      pagination: { total: number };
      hiddenPeople?: true;
    };
    try {
      const r = await h
        .http()
        .get('/api/v1/insights/calendar/day')
        .query({ nodeId, date, layer: 'tasks', page: 1, pageSize: 100 })
        .set(s.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      body = r.body.data;
    } finally {
      spy.mockRestore();
    }
    expect(rows.length).toBeGreaterThan(0);
    const seen = rows.filter((r) => r.open);
    expect(body.rows.map((r) => [r.user.id, r.count])).toEqual(seen.map((r) => [r.user_id, String(r.n)]));
    expect(body.total.count).toBe(String(seen.reduce((a, r) => a + r.n, 0)));
    expect(body.pagination.total).toBe(seen.length);
    expect(body.hiddenPeople === true).toBe(rows.some((r) => !r.open && r.n > 0));
  });
  /**
   * `mixed` of a node (a24b0e4d's faster statement): only people whose own calendar differs from the default on some
   * day, and only days with a holiday of an area, are looked at. The answer must stay the one of the rule: somebody who
   * stands in the node on a shown day has another calendar that day, or a holiday of their area falls on it.
   */
  it('mixed of a node: own calendars that change within the period, equal to the default, deleted; area holidays', async () => {
    const t = o.tenantId;
    const mixed = async (nodeId: string, from: string, to: string) => {
      const r = await h
        .http()
        .get('/api/v1/insights/calendar')
        .query({ nodeId, from, to, layers: 'planned_visits' })
        .set(admin.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return (r.body.data as { mixed: boolean }).mixed;
    };
    const { north, south, t1 } = o.f.nodes;
    const [from, to] = ['2027-01-04', '2027-01-10'];
    // nobody has a calendar of their own
    expect(await mixed(north, from, to)).toBe(false);
    // everybody has one, the default itself
    const def = await h.owner.calendar.findFirstOrThrow({ where: { tenantId: t, isDefault: true, deletedAt: null } });
    const alt = await h.owner.calendar.create({ data: { tenantId: t, code: 'SPALT', name: 'Other state' } });
    const gone = await h.owner.calendar.create({
      data: { tenantId: t, code: 'SPGONE', name: 'Deleted', deletedAt: new Date('2026-12-01T00:00:00Z') },
    });
    const users = await h.owner.user.findMany({ where: { tenantId: t }, select: { id: true } });
    for (const u of users)
      await h.owner.employeeCalendar.create({
        data: { tenantId: t, userId: u.id, calendarId: def.id, effectiveFrom: D('2026-11-01') },
      });
    expect(await mixed(north, from, to)).toBe(false);
    expect(await mixed(south, from, to)).toBe(false);
    // own calendars do not overlap: A has the default until the 4th, a deleted calendar from the 5th to the 7th (counts
    // as none), another from the 8th to the 9th, and the default again from the 10th
    const A = o.f.users.A;
    await h.owner.employeeCalendar.updateMany({
      where: { tenantId: t, userId: A, calendarId: def.id },
      data: { effectiveTo: D('2027-01-04') },
    });
    await h.owner.employeeCalendar.create({
      data: {
        tenantId: t,
        userId: A,
        calendarId: gone.id,
        effectiveFrom: D('2027-01-05'),
        effectiveTo: D('2027-01-07'),
      },
    });
    expect(await mixed(north, from, to)).toBe(false);
    await h.owner.employeeCalendar.create({
      data: {
        tenantId: t,
        userId: A,
        calendarId: alt.id,
        effectiveFrom: D('2027-01-08'),
        effectiveTo: D('2027-01-09'),
      },
    });
    await h.owner.employeeCalendar.create({
      data: { tenantId: t, userId: A, calendarId: def.id, effectiveFrom: D('2027-01-10') },
    });
    expect(await mixed(north, '2027-01-04', '2027-01-07')).toBe(false);
    expect(await mixed(north, '2027-01-07', '2027-01-08')).toBe(true);
    expect(await mixed(north, '2027-01-09', '2027-01-10')).toBe(true);
    expect(await mixed(north, '2027-01-10', '2027-01-10')).toBe(false);
    // and in a node where A does not stand, nobody differs
    expect(await mixed(south, from, to)).toBe(false);
    await h.owner.employeeCalendar.deleteMany({ where: { tenantId: t, calendarId: alt.id } });
    // a holiday of area T1 (where A and B are placed) on the 6th: only a period with the 6th differs
    await h.owner.holiday.create({
      data: {
        tenantId: t,
        territoryNodeId: t1,
        date: D('2027-01-06'),
        name: 'T1 fair',
        labels: { en: 'T1 fair' },
        typeCode: 'PUBLIC',
        optional: false,
      },
    });
    expect(await mixed(north, '2027-01-04', '2027-01-05')).toBe(false);
    expect(await mixed(north, '2027-01-05', '2027-01-06')).toBe(true);
    expect(await mixed(north, '2027-01-07', '2027-01-10')).toBe(false);
  });
});
