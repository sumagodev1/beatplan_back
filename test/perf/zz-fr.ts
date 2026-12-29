// fr.ts <case> [plan]: one read of FigureReader on the long-period database, with its time (or its plan)
import { createRequire } from 'node:module';
const W = '/Users/sumagoinfotechpvtltd/Documents/BeatPlan/.worktrees/b4a';
const r = createRequire(W + '/package.json');
r('dotenv').config({ path: W + '/.env', quiet: true });
const { FigureReader } = await import(process.env.READER ?? W + '/src/insights/kpi/figure-reader.ts');
const { Prisma } = await import(W + '/src/generated/prisma/client.ts');
const { PeriodFactsService } = await import(W + '/src/insights/facts/period-facts.service.ts');
const u = new URL(process.env.TEST_DATABASE_URL!); u.port = '55484'; u.pathname = '/beatplan_test_b4along';
const pg = r('pg'); const c = new pg.Client({ connectionString: u.href }); await c.connect();
const [t] = (await c.query(`select id, timezone from tenants where id=(select tenant_id from kpi_daily_facts limit 1)`)).rows;
const [{ d: today }] = (await c.query(`select max(date)::text d from kpi_daily_facts`)).rows;
const [lead] = (await c.query(`select id from users where employee_code='LEAD' and tenant_id=$1`, [t.id])).rows;
const [top] = (await c.query(`select node_id id from node_user_assignments where user_id=$1`, [lead.id])).rows;
await c.query('begin isolation level repeatable read'); await c.query(`select set_config('app.current_tenant_id','${t.id}',true)`); await c.query('set local role beatplan_api');
if (process.env.JIT) await c.query('set local jit=' + process.env.JIT);
if (process.env.WM) await c.query(`set local work_mem='${process.env.WM}'`);
const plan = process.argv[3] === 'plan';
const run = async (q: any) => { const t0 = performance.now(); const text = q.text ?? q.sql; const res = await c.query((plan ? 'EXPLAIN (ANALYZE, BUFFERS) ' : '') + text, q.values); console.log('  stmt', Math.round(performance.now() - t0), 'ms', res.rowCount, 'rows'); if (plan) console.log(res.rows.map((x: any) => x['QUERY PLAN']).join('\n').slice(0, 90000)); return plan ? [] : res.rows; };
const tx = { $queryRaw: (s: any, ...v: any[]) => run(s?.raw ? Prisma.sql(s, ...v) : s), tenant: { findUniqueOrThrow: async () => ({ timezone: t.timezone }) }, workflowDefinition: { findMany: async () => (await c.query(`select version, definition, key from workflow_definitions`)).rows, findFirst: async () => null } } as any;
const add = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const L = (from: string, to: string) => ({ from, to, edition: 'LIVE' });
const year = L(add(today, -365), today); const prev = L(add(today, -731), add(today, -366));
const weeks = Array.from({ length: 53 }, (_, i) => L(add(year.from, i * 7), i === 52 ? today : add(year.from, i * 7 + 6)));
const days = Array.from({ length: 92 }, (_, i) => L(add(today, i - 91), add(today, i - 91)));
const M = ['planned_visits', 'completed_visits', 'completed_planned_visits', 'planned_to_date', 'missed_visits', 'pending_visits', 'productive_visits', 'unplanned_visits'];
const open = (user: any) => Prisma.sql`(${user} = ${lead.id}::uuid OR ${user} IN (SELECT a.user_id FROM node_user_assignments a JOIN hierarchy_closure hc ON hc.descendant_id=a.node_id AND hc.ancestor_id=${top.id}::uuid WHERE a.tree_key='ORG_REPORTING' AND a.is_primary))`;
const loc = (o: any) => [{ id: 'A', measures: ['distance_km'], open: o }, { id: 'B', measures: ['expected_minutes', 'tracked_minutes'], open: o }];
const org = { subject: { kind: 'ORG' }, filters: {}, limit: null }; const node = { subject: { kind: 'NODE', id: top.id, treeKey: 'ORG_REPORTING' }, filters: {}, limit: null };
const users = (await c.query(`select id::text from users`)).rows.map((x: any) => x.id);
var cases: Record<string, any[]> = {
  org_year: [org, [year], null, loc(null)], org_weeks: [org, [year, prev, ...weeks], null, loc(null)], org_days: [org, [L(add(today, -91), today), ...days], null, loc(null)],
  org_people: [org, [year, prev], { by: 'USER', ids: users }, loc(null)], org_byday: [org, [year], { by: 'DAY' }, loc(null)],
  lead_year: [node, [year], null, loc(open)], lead_weeks: [node, [year, prev, ...weeks], null, loc(open)], lead_people: [node, [year, prev], { by: 'USER', ids: users }, loc(open)],
};
const half = (u: any) => Prisma.sql`(${u}::text < '8')`; for (const k of ['year', 'weeks', 'people']) cases['half_' + k] = [cases['lead_' + k]![0], cases['lead_' + k]![1], cases['lead_' + k]![2], [...loc(half), { id: 'C', measures: ['tracked_minutes'], open: null }]];
cases.half_byday = [org, [L(add(today, -40), add(today, 5))], { by: 'DAY' }, loc(half)];
const reader = new FigureReader({ treeReady: async () => true } as any, new PeriodFactsService({} as any, {} as any, {} as any));
for (const name of process.argv[2]!.split(',')) {
  const [s, ranges, rows, located] = cases[name]!; const t0 = performance.now();
  const out = await reader.sums(tx, { tenantId: t.id, today, timezone: t.timezone, actorId: lead.id }, s, ranges, M, rows, located);
  if (process.env.HASH) { const norm = [...out].map(([k, m]: any) => [k, [...m].sort((a: any, b: any) => (a[0] < b[0] ? -1 : 1)).map(([x, v]: any) => [x, Object.keys(v).sort().map((y) => [y, Object.keys(v[y]).sort().map((z) => [z, z === 'people' ? Object.entries(v[y][z]).sort() : v[y][z]])])])]); console.log(name, 'hash', r('node:crypto').createHash('md5').update(JSON.stringify(norm)).digest('hex')); }
  console.log(name, Math.round(performance.now() - t0), 'ms', JSON.stringify(out.get(`LIVE|${year.from}|${year.to}`)?.get('') ?? null)?.slice(0, 400));
}
await c.end();
