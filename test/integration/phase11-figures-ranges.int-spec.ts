import { createHash, randomUUID } from 'node:crypto';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import {
  FigureReader,
  type Located,
  locatedKey,
  type MeasureSum,
  type Range,
  rangeKey,
  type RowsOf,
  type Scoped,
  type Sums,
  TOTAL,
} from '../../src/insights/kpi/figure-reader.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const TODAY = '2026-12-10';
const [FROM, TO] = ['2026-10-01', '2026-12-31'];
const PEOPLE = 7;
const DYN = 'field:km';
const WHOLE = new Set(['planned_visits']);
const MEASURES = ['planned_visits', 'completed_visits', 'tasks_due', DYN];
type Fact = { user: string; date: IsoDay; edition: Range['edition']; node: string; v: Record<string, number | null> };

/**
 * A request reads all its ranges together and every fact once (§2.8). Here the same sums are made in plain code, fact by
 * fact and range by range, over random facts and random ranges that overlap, touch, have gaps and end after today.
 */
describeDb('Phase 11 B4a — many ranges in one statement', () => {
  let h: Harness;
  let tenantId = '';
  let nodes: string[] = [];
  const users: string[] = Array.from({ length: PEOPLE }, () => randomUUID()).sort();
  const me = users[0]!;
  const open = new Set(users.slice(0, 4));
  const facts: Fact[] = [];
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;

  beforeAll(async () => {
    h = await createHarness();
    const A = await seedTestTenant(h, 'P11RNG');
    tenantId = A.tenantId;
    nodes = [A.nodeIds.ORG_REPORTING!.root!, A.nodeIds.ORG_REPORTING!.team!];
    for (const [i, id] of users.entries())
      await h.owner.user.create({
        data: {
          id,
          tenantId,
          employeeCode: `RNG-${i}`,
          name: `Range ${i}`,
          mobile: `93333333${10 + i}`,
          status: 'ACTIVE',
        },
      });
    await h.owner.$executeRawUnsafe(`SELECT ensure_kpi_fact_partitions(DATE '${FROM}', 6)`);
    for (const edition of ['LIVE', 'CLOSED'] as const)
      for (const user of users)
        for (let date = FROM; date <= TO; date = addDays(date, 1)) {
          if (rnd(4) === 0) continue; // a day without a fact
          facts.push({
            user,
            date,
            edition,
            node: nodes[rnd(2)]!,
            v: {
              planned_visits: rnd(5),
              completed_visits: rnd(4),
              // its source is deleted on a few days: no partial sum
              tasks_due: rnd(60) ? rnd(3) : null,
              distance_km: rnd(3) ? rnd(50) + 0.5 : 0,
              tracked_minutes: rnd(80) ? rnd(100) : null,
              ...(rnd(20) ? { [DYN]: rnd(9) } : {}),
            },
          });
        }
    await h.owner.kpiDailyFact.createMany({
      data: facts.map((f) => ({
        tenantId,
        userId: f.user,
        date: new Date(`${f.date}T00:00:00Z`),
        edition: f.edition,
        orgNodeId: f.node,
        plannedVisits: f.v.planned_visits,
        completedVisits: f.v.completed_visits,
        tasksDue: f.v.tasks_due,
        distanceKm: f.v.distance_km,
        trackedMinutes: f.v.tracked_minutes,
        dyn: DYN in f.v ? { [DYN]: f.v[DYN] } : {},
      })),
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  /** The sums made by hand. */
  const expected = (s: Scoped, ranges: Range[], rows: RowsOf | null, located: Located[]) => {
    const out: Record<string, Record<string, Record<string, MeasureSum>>> = {};
    const sum = (list: Fact[], m: string): MeasureSum => {
      const days = list.filter((f) => WHOLE.has(m) || f.date <= TODAY);
      if (m === DYN) {
        const missing = days
          .filter((f) => !(m in f.v))
          .map((f) => f.date)
          .sort()
          .at(-1);
        return { v: total(days.map((f) => f.v[m] ?? 0)), ...(missing ? { missing } : {}) };
      }
      return { v: days.some((f) => f.v[m] === null) ? null : total(days.map((f) => f.v[m]!)) };
    };
    const total = (n: number[]) => String(n.reduce((a, b) => a + b, 0));
    const works = (f: Fact, m: string) => (WHOLE.has(m) || f.date <= TODAY) && !!f.v[m];
    for (const r of ranges) {
      const cells = new Map<string, Fact[]>();
      for (const f of facts) {
        if (f.edition !== r.edition || f.date < r.from || f.date > r.to) continue;
        if (s.subject.kind === 'NODE' && s.subject.id === nodes[1] && f.node !== nodes[1]) continue;
        if (rows?.by === 'USER' && !rows.ids.includes(f.user)) continue;
        const keys = [TOTAL, ...(rows?.by === 'DAY' ? [f.date] : rows?.by === 'USER' ? [f.user] : [])];
        for (const k of keys) cells.set(k, [...(cells.get(k) ?? []), f]);
      }
      const at = (out[rangeKey(r)] = {} as Record<string, Record<string, MeasureSum>>);
      for (const [k, list] of cells) {
        const cell = (at[k] = Object.fromEntries(MEASURES.map((m) => [m, sum(list, m)])));
        for (const g of located) {
          const counts = (f: Fact) => !g.open || open.has(f.user);
          for (const m of g.measures) cell[locatedKey(g, m)] = sum(list.filter(counts), m);
          const some = list.filter((f) => g.measures.some((m) => works(f, m)));
          const others = [...new Set(some.filter((f) => counts(f) && f.user !== me).map((f) => f.user))];
          const left = [...new Set(some.filter((f) => !counts(f)).map((f) => f.user))].sort();
          cell[g.id] = {
            v: '0',
            people: {
              some: some.some(counts),
              ...(others.length === 1 ? { one: others[0]! } : others.length ? { several: true as const } : {}),
              ...(left.length ? { left: createHash('md5').update(left.join(',')).digest('hex') } : {}),
            },
          };
        }
      }
    }
    return out;
  };
  /** The same shape, numbers without trailing zeros. */
  const plain = (sums: Sums) =>
    Object.fromEntries(
      [...sums].map(([r, cells]) => [
        r,
        Object.fromEntries(
          [...cells].map(([k, x]) => [
            k,
            Object.fromEntries(
              Object.entries(x).map(([m, y]) => [m, { ...y, v: y.v === null ? null : String(Number(y.v)) }]),
            ),
          ]),
        ),
      ]),
    );

  const L = (from: IsoDay, to: IsoDay, edition: Range['edition'] = 'LIVE'): Range => ({ from, to, edition });
  const every = (n: number, from: IsoDay, to: IsoDay) => {
    const out: Range[] = [];
    for (let d = from; d <= to; d = addDays(d, n)) out.push(L(d, addDays(d, n - 1) < to ? addDays(d, n - 1) : to));
    return out;
  };
  const random = (n: number) =>
    Array.from({ length: n }, () => {
      const from = addDays(FROM, rnd(85));
      return L(from, addDays(from, rnd(30)), rnd(3) ? 'LIVE' : 'CLOSED');
    });
  const unique = (list: Range[]) => [...new Map(list.map((r) => [rangeKey(r), r])).values()];
  const cases: [string, () => Range[]][] = [
    ['one range', () => [L('2026-11-01', '2026-11-30')]],
    ['one range that ends after today', () => [L('2026-12-01', '2026-12-31')]],
    [
      'a period, the one before and its closed copy',
      () => [L('2026-11-09', '2026-11-15'), L('2026-11-02', '2026-11-08'), L('2026-11-09', '2026-11-15', 'CLOSED')],
    ],
    [
      'a period with its weeks and the period before',
      () => [L('2026-11-02', '2026-12-31'), L('2026-10-01', '2026-11-01'), ...every(7, '2026-11-02', '2026-12-31')],
    ],
    ['a period by day', () => [L('2026-11-25', '2026-12-15'), ...every(1, '2026-11-25', '2026-12-15')]],
    ['twelve random ranges', () => random(12)],
    ['thirty random ranges', () => random(30)],
  ];
  const who = (u: Prisma.Sql) => Prisma.sql`${u} = ANY(${[...open]}::uuid[])`;
  const located: Located[] = [
    { id: 'A', measures: ['distance_km'], open: who },
    { id: 'B', measures: ['distance_km', 'completed_visits', DYN], open: null },
    { id: 'C', measures: ['tracked_minutes', 'planned_visits', DYN], open: who },
  ];

  describe.each(cases)('%s', (_, ranges) => {
    it.each([
      ['the figure', null],
      ['by person', { by: 'USER', ids: users.slice(0, 6) }],
      ['by day', { by: 'DAY' }],
    ] as [string, RowsOf | null][])('%s: every sum, every reason and the people behind it', async (_, rows) => {
      const list = unique(ranges());
      for (const subject of [{ kind: 'ORG' }, { kind: 'NODE', id: nodes[1]!, treeKey: 'ORG_REPORTING' }] as const) {
        const s: Scoped = { subject, filters: {}, limit: null };
        for (const g of [located, []]) {
          const sums = await h.app
            .get(PrismaService)
            .withTenant(tenantId, (tx) =>
              h.app
                .get(FigureReader)
                .sums(
                  tx,
                  { tenantId, today: TODAY, timezone: 'Asia/Kolkata', actorId: me },
                  s,
                  list,
                  MEASURES,
                  rows,
                  g,
                ),
            );
          expect(plain(sums)).toEqual(expected(s, list, rows, g));
        }
      }
    });
  });
});
