import { vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.schema.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import { ReportReader } from '../../src/insights/reports/report-reader.js';
import { CORE_DATASETS } from '../../src/insights/builder/datasets/core.js';
import { operatorsOf, type FieldDef } from '../../src/insights/builder/builder-types.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Cell = string | boolean | null | { code: string; label: string } | { id: string; name: string };
type Answer = {
  columns: { key: string; label: string; type: string; kind: string }[];
  rows: { cells: Record<string, Cell>; level?: number }[];
  total: number;
  totals: Record<string, Cell> | null;
  hiddenFields: string[];
  limited: boolean;
  restricted: boolean;
  period: { from: string; to: string } | null;
  chart: { points: { x: Cell; y: (string | null)[] }[] } | null;
};
const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const BUILDER = ['portal.org.access', 'report.builder.use'];
// mobile numbers are unique among active people of every organization: a fresh one per run
const base = 6_000_000_000 + (Date.now() % 1_000_000_000);
const mobile = (n: number) => String(base + n);
const name = (c: Cell | undefined) => (c && typeof c === 'object' && 'name' in c ? c.name : JSON.stringify(c));
const code = (c: Cell | undefined) => (c && typeof c === 'object' && 'code' in c ? c.code : JSON.stringify(c));

/** The report builder (PHASE11_CONTRACT §5, B8): catalogue, query plan and preview on RPT-FIX. */
describeDb('Phase 11 B8 — report builder', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};

  beforeAll(async () => {
    h = await createHarness();
    org = await rptFix(h, 'BLD');
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // the whole organization, no locations
      builder: {
        name: 'Builder org',
        mobile: mobile(1),
        places: [],
        grants: [
          {
            scope: 'ORG',
            keys: [...BUILDER, 'att.record.view', 'visit.record.view', 'customer.record.view', 'employee.record.view'],
          },
        ],
      },
      // RX1 only, with locations
      lead: {
        name: 'Builder lead',
        mobile: mobile(2),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys: [...BUILDER, 'att.record.view', 'visit.record.view', 'gps.timeline.view'] }],
      },
      // the whole organization for attendance, locations only of RX1
      narrow: {
        name: 'Builder narrow',
        mobile: mobile(3),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: [...BUILDER, 'att.record.view'] },
          { scope: sub, keys: ['gps.timeline.view'] },
        ],
      },
      // reads standard reports with report.data.view: never the builder
      auditor: {
        name: 'Builder auditor',
        mobile: mobile(4),
        places: [],
        grants: [
          { scope: 'ORG', keys: ['portal.org.access', 'report.standard.view', 'report.data.view', 'att.record.view'] },
        ],
      },
    };
    for (const v of Object.values(viewers)) await addFixViewer(h, org.f, v);
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  const get = (who: string, path: string) => h.http().get(`/api/v1${path}`).set(s[who]!.headers);
  const post = (who: string, query: object, page: object = {}) =>
    h
      .http()
      .post('/api/v1/reports/query')
      .set(s[who]!.headers)
      .send({ query, ...page });
  const ask = async (who: string, query: object, page: object = {}): Promise<Answer> => {
    const r = await post(who, query, page);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Answer;
  };
  const att = (x: object = {}) => ({ dataset: 'attendance_day', period: WEEK, ...x });
  const people = (a: Answer, key = 'employee') => a.rows.map((r) => name(r.cells[key])).sort();

  // ───────────────────────────── catalogue ─────────────────────────────

  it('lists the datasets the person may open, and none without report.builder.use', async () => {
    const all = await get('admin', '/reports/datasets');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const keys = (all.body.data.datasets as { key: string }[]).map((d) => d.key);
    expect(keys).toEqual(expect.arrayContaining(['attendance_day', 'visit', 'customer', 'task', 'employee']));
    const narrow = await get('narrow', '/reports/datasets');
    expect((narrow.body.data.datasets as { key: string }[]).map((d) => d.key).sort()).toEqual(
      ['attendance_correction', 'attendance_day', 'leave_request'].sort(),
    );
    // report.data.view never opens the builder (§5.1)
    expect((await get('auditor', '/reports/datasets')).status).toBe(403);
    expect((await post('auditor', att({ columns: [{ field: 'date' }] }))).status).toBe(403);
  });

  it('a dataset without its key answers 403, an unknown one 404', async () => {
    const r = await get('narrow', '/reports/datasets/visit');
    expect([r.status, r.body.error.code, r.body.error.details.missing]).toEqual([
      403,
      'FORBIDDEN',
      ['visit.record.view'],
    ]);
    expect((await get('admin', '/reports/datasets/nothing')).status).toBe(404);
    expect((await post('narrow', { dataset: 'visit', columns: [{ field: 'status' }] })).status).toBe(403);
  });

  it('the metadata leaves out the fields one may not use, and says the sensitivity of the others', async () => {
    const meta = async (who: string) => {
      const r = await get(who, '/reports/datasets/attendance_day');
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data as { fields: { key: string; sensitivity: string; operators: string[]; values?: unknown[] }[] };
    };
    const without = (await meta('builder')).fields.map((f) => f.key);
    expect(without).toContain('worked_minutes');
    expect(without).not.toContain('check_in_lat');
    const withGps = await meta('lead');
    const lat = withGps.fields.find((f) => f.key === 'check_in_lat')!;
    expect(lat.sensitivity).toBe('LOCATION');
    const status = withGps.fields.find((f) => f.key === 'status')!;
    expect(status.operators).toEqual(['eq', 'neq', 'in', 'notIn', 'isEmpty', 'isNotEmpty']);
    expect(status.values!.length).toBeGreaterThan(0);
  });

  // ───────────────────────────── rows ─────────────────────────────

  it('rows of the period, in scope only, with names and coded values', async () => {
    const q = att({
      columns: [{ field: 'date' }, { field: 'employee' }, { field: 'status' }, { field: 'worked_minutes' }],
    });
    const all = await ask('builder', q);
    expect(all.total).toBe(10);
    expect(all.limited).toBe(false);
    expect(people(all).filter((x) => x === 'P1')).toHaveLength(6);
    const mon = all.rows.find((r) => r.cells.date === RPT.mon && name(r.cells.employee) === 'P2')!;
    expect(code(mon.cells.status)).toBe('PRESENT');
    expect(mon.cells.worked_minutes).toBe('480');
    // the newest day first, then by the row
    expect(all.rows[0]!.cells.date).toBe(RPT.sun);
    const lead = await ask('lead', q);
    expect(lead.limited).toBe(true);
    expect(people(lead)).toContain('P1');
    expect(people(lead)).toContain('P2');
    expect(people(lead)).not.toContain('P3');
    // pages
    const p2 = await ask('builder', q, { page: 2, pageSize: 25 });
    expect([p2.rows.length, p2.total]).toEqual([0, 10]);
  });

  it('every operator of every field type of the core datasets is accepted with a value of its type', async () => {
    const sample = (f: FieldDef, op: string): unknown => {
      if (['isEmpty', 'isNotEmpty', 'thisWeek', 'thisMonth'].includes(op)) return undefined;
      if (op === 'lastDays') return 30;
      const one: Record<string, unknown> = {
        text: 'x',
        status: 'PRESENT',
        master: 'PRESENT',
        boolean: true,
        date: RPT.mon,
        datetime: RPT.mon,
        time: '09:00',
        user: org.p.P1,
        node: org.n.RX1,
        customer: org.shop,
      };
      const v = one[f.type] ?? 1;
      if (op === 'in' || op === 'notIn') return [v];
      if (op === 'between') return [v, v];
      return v;
    };
    const tried = new Set<string>();
    for (const d of CORE_DATASETS)
      for (const f of d.fields) {
        if (f.sensitivity === 'LOCATION' || f.requires?.length) continue;
        for (const op of operatorsOf(f.type)) {
          if (f.type === 'node' && f.tree !== 'ORG_REPORTING') continue;
          const r = await post('admin', {
            dataset: d.key,
            columns: [{ field: f.key }],
            filters: [{ field: f.key, op, ...(sample(f, op) === undefined ? {} : { value: sample(f, op) }) }],
          });
          expect(r.status, `${d.key}.${f.key} ${op}: ${JSON.stringify(r.body)}`).toBe(200);
          tried.add(`${f.type}:${op}`);
        }
      }
    expect(tried.size).toBeGreaterThan(80);
  }, 300_000);

  it('filters mean what they say', async () => {
    const q = (filters: object[]) => att({ columns: [{ field: 'employee' }, { field: 'status' }], filters });
    expect(people(await ask('builder', q([{ field: 'employee', op: 'eq', value: org.p.P2 }])))).toEqual(['P2', 'P2']);
    const notLate = await ask('builder', q([{ field: 'status', op: 'notIn', value: ['LATE', 'ABSENT'] }]));
    expect(notLate.total).toBe(8);
    const empty = await ask('builder', q([{ field: 'check_out_at', op: 'isEmpty' }]));
    // ABSENT, open Saturday, WEEKLY_OFF of P1 and the leave of P2
    expect(empty.total).toBe(4);
    const between = await ask('builder', q([{ field: 'worked_minutes', op: 'between', value: [480, 500] }]));
    expect(people(between)).toEqual(['P1', 'P2']);
    // neq keeps the rows without a value
    expect((await ask('builder', q([{ field: 'late_minutes', op: 'neq', value: 40 }]))).total).toBe(9);
    // a wildcard of the person is a plain character
    const names = (filters: object[]) => ask('builder', { dataset: 'employee', columns: [{ field: 'name' }], filters });
    expect((await names([{ field: 'name', op: 'contains', value: '%' }])).total).toBe(0);
    expect((await names([{ field: 'name', op: 'startsWith', value: 'P' }])).rows.map((r) => r.cells.name)).toEqual(
      expect.arrayContaining(['P1', 'P2', 'P3']),
    );
  });

  // ───────────────────────────── groups ─────────────────────────────

  it('groups count only rows in scope, with subtotals per level and totals', async () => {
    const q = att({
      groupBy: [{ field: 'employee' }, { field: 'status' }],
      aggregates: [{ fn: 'COUNT' }, { fn: 'SUM', field: 'worked_minutes' }],
    });
    const a = await ask('builder', q);
    expect(a.totals).toMatchObject({ 'aggregate:0': '10', 'aggregate:1': '2840' });
    const p1 = a.rows.filter((r) => name(r.cells.employee) === 'P1');
    const head = p1.find((r) => r.level === 1)!;
    expect(head.cells['aggregate:0']).toBe('6');
    expect(p1.filter((r) => r.level === 2).reduce((n, r) => n + Number(r.cells['aggregate:0']), 0)).toBe(6);
    // the subtotal comes before its members
    expect(a.rows.indexOf(head)).toBeLessThan(a.rows.indexOf(p1.find((r) => r.level === 2)!));
    const lead = await ask('lead', q);
    expect(Number(lead.totals!['aggregate:0'])).toBeLessThan(10);
    expect(lead.rows.some((r) => name(r.cells.employee) === 'P3')).toBe(false);
  });

  it('orders a level by an aggregate, buckets days, draws a chart', async () => {
    const a = await ask(
      'builder',
      att({
        groupBy: [{ field: 'employee' }],
        aggregates: [{ fn: 'COUNT' }],
        sort: [{ by: 'aggregate:0', dir: 'DESC' }],
        chart: { kind: 'BAR', x: 'employee', y: ['aggregate:0'] },
      }),
    );
    expect(a.rows.map((r) => name(r.cells.employee))[0]).toBe('P1');
    expect(a.chart!.points.find((p) => name(p.x) === 'P1')!.y).toEqual(['6']);
    const weeks = await ask(
      'builder',
      att({ groupBy: [{ field: 'date', bucket: 'WEEK' }], aggregates: [{ fn: 'COUNT' }] }),
    );
    expect(weeks.rows.map((r) => [r.cells.date, r.cells['aggregate:0']])).toEqual([[RPT.mon, '10']]);
    // aggregates without groups: one row
    const one = await ask('builder', att({ aggregates: [{ fn: 'AVG', field: 'worked_minutes' }] }));
    expect(one.rows.map((r) => r.cells['aggregate:0'])).toEqual(['473']);
  });

  // ───────────────────────────── refusals ─────────────────────────────

  it('unknown fields, wrong operators and values, columns with groups: 400 with the place', async () => {
    const issues = async (query: object) => {
      const r = await post('builder', query);
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      return (r.body.error.details as { path: string; code: string }[]).map((i) => `${i.path}:${i.code}`);
    };
    expect(await issues(att({ columns: [{ field: 'salary' }] }))).toEqual(['columns.0.field:UNKNOWN_FIELD']);
    expect(
      await issues(att({ columns: [{ field: 'date' }], filters: [{ field: 'status', op: 'gt', value: 'A' }] })),
    ).toEqual(['filters.0.op:OPERATOR_NOT_ALLOWED']);
    expect(
      await issues(att({ columns: [{ field: 'date' }], filters: [{ field: 'employee', op: 'eq', value: 'nobody' }] })),
    ).toEqual(['filters.0.value:WRONG_VALUE']);
    expect(await issues(att({ columns: [{ field: 'date' }], groupBy: [{ field: 'status' }] }))).toContain(
      'columns:COLUMNS_WITH_GROUPS',
    );
    expect(await issues(att({ aggregates: [{ fn: 'SUM', field: 'status' }] }))).toEqual([
      'aggregates.0.fn:AGGREGATE_NOT_ALLOWED',
    ]);
    // the packed form of the prototype is not accepted
    expect((await post('builder', att({ aggregates: ['sum:worked_minutes'] }))).status).toBe(400);
  });

  it('a name from the request never reaches the SQL, a value is always a parameter', async () => {
    const bad = ['date; DROP TABLE users; --', 'date" FROM users --', "date') OR ('1'='1", '__key', 's.tenant_id'];
    for (const field of bad) {
      const r = await post('builder', att({ columns: [{ field }] }));
      expect([field, r.status]).toEqual([field, 400]);
    }
    const r = await ask('builder', {
      dataset: 'employee',
      columns: [{ field: 'name' }],
      filters: [{ field: 'name', op: 'eq', value: "x' OR '1'='1" }],
    });
    expect(r.total).toBe(0);
    expect(await h.owner.user.count({ where: { tenantId: org.tenantId } })).toBeGreaterThan(5);
  });

  it('a field without its permission is refused in columns, filters, groups, aggregates and sort', async () => {
    const refused = async (query: object) => {
      const r = await post('builder', query);
      expect([r.status, r.body.error?.details?.reason], JSON.stringify(r.body)).toEqual([403, 'FIELD_NOT_ALLOWED']);
    };
    await refused(att({ columns: [{ field: 'check_in_lat' }] }));
    await refused(att({ columns: [{ field: 'date' }], filters: [{ field: 'check_in_lat', op: 'gt', value: 1 }] }));
    await refused(att({ groupBy: [{ field: 'check_in_accuracy_m' }], aggregates: [{ fn: 'COUNT' }] }));
    await refused(att({ aggregates: [{ fn: 'MAX', field: 'check_in_lat' }] }));
    await refused(att({ columns: [{ field: 'date' }], sort: [{ by: 'check_in_lat', dir: 'ASC' }] }));
  });

  it('location fields: the scope of gps.timeline.view holds for every row, and the answer is logged', async () => {
    const before = await h.owner.locationAccessAudit.count({ where: { tenantId: org.tenantId } });
    const q = att({ columns: [{ field: 'employee' }, { field: 'check_in_lat' }] });
    const narrow = await ask('narrow', q);
    expect(narrow.limited).toBe(true);
    expect(people(narrow)).not.toContain('P3');
    // without the location field the whole organization
    expect((await ask('narrow', att({ columns: [{ field: 'employee' }] }))).total).toBe(10);
    const logs = await h.owner.locationAccessAudit.findMany({
      where: { tenantId: org.tenantId },
      orderBy: { at: 'asc' },
      skip: before,
    });
    expect(logs).toHaveLength(1);
    expect([...logs[0]!.subjectUserIds, logs[0]!.subjectUserId]).toContain(org.p.P1);
  });

  it('a person, node or customer outside my scope in a filter answers 404', async () => {
    const r = await post(
      'lead',
      att({ columns: [{ field: 'date' }], filters: [{ field: 'employee', op: 'in', value: [org.p.P1, org.p.P3] }] }),
    );
    expect(r.status).toBe(404);
    expect(
      (
        await post(
          'lead',
          att({ columns: [{ field: 'date' }], filters: [{ field: 'employee', op: 'eq', value: org.p.P1 }] }),
        )
      ).status,
    ).toBe(200);
  });

  it('values: at most 50, only of rows in scope', async () => {
    const r = await get('lead', '/reports/datasets/attendance_day/values?field=employee');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const labels = (r.body.data.values as { label: string }[]).map((v) => v.label);
    expect(labels).toContain('P1');
    expect(labels).not.toContain('P3');
    const st = await get('builder', '/reports/datasets/attendance_day/values?field=status&q=pres');
    expect((st.body.data.values as { value: string }[]).map((v) => v.value)).toEqual(['PRESENT']);
    expect((await get('builder', '/reports/datasets/attendance_day/values?field=check_in_lat')).status).toBe(403);
    expect((await get('builder', '/reports/datasets/attendance_day/values?field=nope')).status).toBe(400);
  });

  it('filter options for a dataset: report.builder.use and the dataset key, by their scope (§8.2b)', async () => {
    const options = (who: string, q: Record<string, string>) =>
      h
        .http()
        .get('/api/v1/insights/filter-options')
        .query({ for: 'DATASET', ...q })
        .set(s[who]!.headers);
    const r = await options('lead', { key: 'attendance_day', kind: 'EMPLOYEE', pageSize: '50' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const names = (r.body.data.items as { name: string }[]).map((x) => x.name);
    expect(names).toEqual(expect.arrayContaining(['P1', 'P2']));
    expect(names).not.toContain('P3');
    expect((await options('narrow', { key: 'visit', kind: 'EMPLOYEE' })).status).toBe(403);
    expect((await options('auditor', { key: 'attendance_day', kind: 'EMPLOYEE' })).status).toBe(403);
    expect((await options('builder', { key: 'nothing', kind: 'EMPLOYEE' })).status).toBe(404);
  });

  // ───────────────────────────── rollups and ageing (§5.5) ─────────────────────────────

  // the plans of KPI-FIX are in January 2027
  const YEAR = { from: '2026-07-01', to: '2027-06-30' };
  const plans = (x: object = {}) => ({ dataset: 'plan', dateField: 'period_start', period: YEAR, ...x });

  it('rollups: related records per row and per group, with their filters, as counted in the database', async () => {
    const meta = await get('admin', '/reports/datasets/plan');
    const rel = (meta.body.data.relations as { key: string; dataset: string; fields: { key: string }[] }[])[0]!;
    expect([rel.key, rel.dataset]).toEqual(['items', 'plan_item']);
    expect(rel.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['state', 'value', 'date']));

    const [db] = await h.owner.$queryRaw<{ plans: bigint; items: bigint; executed: bigint }[]>`
      SELECT count(DISTINCT p.id) AS plans, count(i.id) AS items, count(i.id) FILTER (WHERE i.state = 'EXECUTED') AS executed
        FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
        LEFT JOIN plan_items i ON i.plan_id = p.id AND i.deleted_at IS NULL
       WHERE p.tenant_id = ${org.tenantId}::uuid AND p.deleted_at IS NULL
         AND pp.start_date BETWEEN ${YEAR.from}::date AND ${YEAR.to}::date`;
    expect(Number(db!.items)).toBeGreaterThan(0);
    const one = await ask(
      'admin',
      plans({
        aggregates: [{ fn: 'COUNT' }],
        rollups: [
          { relation: 'items', fn: 'COUNT' },
          { relation: 'items', fn: 'COUNT', filters: [{ field: 'state', op: 'eq', value: 'EXECUTED' }] },
        ],
      }),
    );
    expect(one.rows[0]!.cells).toMatchObject({
      'aggregate:0': String(db!.plans),
      'rollup:0': String(db!.items),
      'rollup:1': String(db!.executed),
    });
    expect(one.columns.map((c) => c.kind)).toEqual(['AGGREGATE', 'ROLLUP', 'ROLLUP']);
    // per row: a plan without items has 0, and the rows add up to the same
    const rows = await ask(
      'admin',
      plans({ columns: [{ field: 'kind' }], rollups: [{ relation: 'items', fn: 'COUNT' }] }),
      {
        pageSize: 100,
      },
    );
    expect(rows.rows.reduce((n, r) => n + Number(r.cells['rollup:0']), 0)).toBe(Number(db!.items));
    // per group, sorted by the rollup
    const g = await ask(
      'admin',
      plans({
        groupBy: [{ field: 'kind' }],
        aggregates: [{ fn: 'COUNT' }],
        rollups: [{ relation: 'items', fn: 'COUNT' }],
        sort: [{ by: 'rollup:0', dir: 'DESC' }],
      }),
    );
    expect(g.totals!['rollup:0']).toBe(String(db!.items));
    const counts = g.rows.map((r) => Number(r.cells['rollup:0']));
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
  });

  it('rollups are refused for records one may not open, and checked like aggregates', async () => {
    const bad = async (who: string, x: object, status = 400) => {
      const r = await post(who, plans(x));
      expect(r.status, JSON.stringify(r.body)).toBe(status);
      return r.body.error as { details: { path: string; code: string }[] };
    };
    const issue = (e: { details: { path: string; code: string }[] }) => e.details.map((d) => `${d.path} ${d.code}`);
    const cols = { columns: [{ field: 'kind' }] };
    expect(issue(await bad('admin', { ...cols, rollups: [{ relation: 'nothing', fn: 'COUNT' }] }))).toEqual([
      'rollups.0.relation UNKNOWN_FIELD',
    ]);
    expect(issue(await bad('admin', { ...cols, rollups: [{ relation: 'items', fn: 'SUM' }] }))).toEqual([
      'rollups.0.field REQUIRED',
    ]);
    expect(
      issue(await bad('admin', { ...cols, rollups: [{ relation: 'items', fn: 'COUNT_DISTINCT', field: 'state' }] })),
    ).toEqual(['rollups.0.fn AGGREGATE_NOT_ALLOWED']);
    expect(
      issue(await bad('admin', { ...cols, rollups: [{ relation: 'items', fn: 'SUM', field: 'nothing' }] })),
    ).toEqual(['rollups.0.field UNKNOWN_FIELD']);
    // the injection of a field name is a field that does not exist
    expect(
      issue(
        await bad('admin', {
          ...cols,
          rollups: [{ relation: 'items', fn: 'COUNT', filters: [{ field: 'state; DROP TABLE plans', op: 'isEmpty' }] }],
        }),
      ),
    ).toEqual(['rollups.0.filters.0.field UNKNOWN_FIELD']);
  });

  it('ageing: whole days in the state since its last change, else since the record was made, and the age group', async () => {
    // core records change state in their own tables: their age counts from their making (the log holds entity records)
    const task = await h.owner.task.findFirstOrThrow({ where: { tenantId: org.tenantId, deletedAt: null } });
    await h.owner.task.update({ where: { id: task.id }, data: { createdAt: new Date(Date.now() - 2 * 86_400_000) } });
    const meta = await get('admin', '/reports/datasets/task');
    expect(meta.body.data.ageing).toBe(true);
    const r = await ask('admin', {
      dataset: 'task',
      dateField: 'created_at',
      period: YEAR,
      columns: [{ field: 'title' }, { field: 'days_in_state' }, { field: 'ageing_bucket' }],
      filters: [{ field: 'title', op: 'eq', value: task.title }],
    });
    expect(r.rows.map((x) => [x.cells.days_in_state, code(x.cells.ageing_bucket)])).toEqual([['2', 'D0_7']]);
    // the others count from their making: whole days, and their group follows the master list
    const all = await ask(
      'admin',
      {
        dataset: 'task',
        dateField: 'created_at',
        period: YEAR,
        columns: [{ field: 'days_in_state' }, { field: 'ageing_bucket' }],
      },
      {
        pageSize: 100,
      },
    );
    for (const x of all.rows) {
      const d = Number(x.cells.days_in_state);
      expect(Number.isInteger(d) && d >= 0).toBe(true);
      expect(code(x.cells.ageing_bucket)).toBe(d <= 7 ? 'D0_7' : d <= 30 ? 'D8_30' : 'D31_PLUS');
    }
    // grouped by age group, with the average of the days
    const g = await ask('admin', {
      dataset: 'task',
      dateField: 'created_at',
      period: YEAR,
      groupBy: [{ field: 'ageing_bucket' }],
      aggregates: [{ fn: 'COUNT' }, { fn: 'AVG', field: 'days_in_state' }],
    });
    expect(Number(g.totals!['aggregate:0'])).toBe(all.total);
    // a dataset without a workflow has no ageing
    expect((await get('admin', '/reports/datasets/attendance_day')).body.data.ageing).toBe(false);
  });

  it('limits: columns, period, groups and time', async () => {
    const many = Array.from({ length: 41 }, () => ({ field: 'date' }));
    expect((await post('builder', att({ columns: many }))).status).toBe(400);
    const long = await post(
      'builder',
      att({ period: { from: '2026-01-01', to: '2027-01-10' }, columns: [{ field: 'date' }] }),
    );
    expect([long.status, long.body.error.details?.[0]?.code]).toEqual([400, 'OUT_OF_RANGE']);
    const config = h.app.get<AppConfig>(APP_CONFIG);
    const was = config.REPORT_TIMEOUT_MS;
    config.REPORT_TIMEOUT_MS = 200;
    // the data of the fixture is small: every statement of the answer is made slower than the limit
    const reader = h.app.get(ReportReader);
    const real = reader.hashed.bind(reader);
    const spy = vi.spyOn(reader, 'hashed').mockImplementation((tx, once, ask) =>
      real(tx, once, async () => {
        await tx.$queryRaw`SELECT pg_sleep(0.5)`;
        return ask();
      }),
    );
    try {
      const r = await post('builder', att({ groupBy: [{ field: 'employee' }], aggregates: [{ fn: 'COUNT' }] }));
      expect([r.status, r.body.error?.code], JSON.stringify(r.body)).toEqual([503, 'REPORT_TIMEOUT']);
    } finally {
      spy.mockRestore();
      config.REPORT_TIMEOUT_MS = was;
    }
    // and the next run has the whole time again
    expect((await post('builder', att({ aggregates: [{ fn: 'COUNT' }] }))).status).toBe(200);
  });
});
