import { globSync, readFileSync } from 'node:fs';
import { orElse } from './or-else.js';

/** Something with the name of a column in it: `a.x`, `${t}.x`, "x", or a first argument without a table */
const COLUMN = /(?:\b[a-z_]\w*|\})\.\s*(?:[a-z_]\w*|"\w+")|"\w+"|^COALESCE\s*\(\s*[a-z_]\w*\s*,/i;
const BEFORE = /(?:<>|<=|>=|(?<![:<>=!])=|<|(?<!=)>|\bIN\s*\(|(?:<>|<=|>=|=|<|>)\s*(?:ANY|ALL|SOME)\s*\()\s*$/i;
const AFTER = /^\s*(?:::\w+)?\s*(?:=(?!>)|<>|<=|>=|<|>|@>|<@|&&|\b(?:NOT\s+)?(?:IN|LIKE|ILIKE|BETWEEN)\b)/i;
/** `SET x = COALESCE(…)`: a value, not a condition */
const ASSIGNED = /(?:\bSET|,)\s+"?\w+"?\s*=\s*$/i;

/** Every COALESCE beside a comparison, with a column on one of the two sides, as one line of text. */
function compared(text: string): string[] {
  return [...text.matchAll(/\bCOALESCE\s*\(/gi)].flatMap((m) => {
    let end = m.index + m[0].length;
    for (let open = 1; open && end < text.length; end++) open += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0;
    const before = text.slice(Math.max(0, m.index - 80), m.index);
    const [inside, after] = [text.slice(m.index, end), text.slice(end, end + 40)];
    const left = BEFORE.test(before) && !ASSIGNED.test(before);
    if (!left && !AFTER.test(after)) return [];
    const other = left ? before.trimEnd().split(/\s+/).slice(-2).join(' ') : after;
    if (!COLUMN.test(inside) && !COLUMN.test(other)) return [];
    return [`${left ? `${other} ` : ''}${inside}${left ? '' : after}`.replace(/\s+/g, ' ').trim().slice(0, 90)];
  });
}
/** Looked at on 2026-12-31. A new place belongs here only with the rows it reads as the API role; else `orElse`. */
const LOOKED_AT: Record<string, string[]> = {
  // the rows are found by a person, a plan or a day beside it, or the table is small
  'src/attendance/attendance-context.ts': [
    'COALESCE((SELECT pr.joining_date FROM employee_profiles',
    'COALESCE( (SELECT h.to_status FROM employee_status_history',
  ],
  'src/beats/beats.service.ts': ['coalesce(effective_to'],
  'src/planning/plan-generation.service.ts': ['COALESCE(wi.end_date, wi.date) >=', 'COALESCE(i.end_date, i.date) >='],
  'src/tracking/tracking-admin.service.ts': [
    'COALESCE(last_sample_at, received_at) >=',
    'COALESCE(first_sample_at, received_at) <',
  ],
  'src/insights/reports/datasets/tracking.ts': ["COALESCE(f.tracking_rule ->> 'mode'", 'COALESCE(al.ended_at'],
  'src/insights/reports/datasets/visits.ts': ['COALESCE(v.outcome'],
  'src/planning/exceptions.service.ts': ['r.chain_count > COALESCE((SELECT max(m.chain_count)'],
  // a nightly job over all files
  'src/files/files.service.ts': ['COALESCE(m.detached_at, m.created_at) <'],
  // parameters only, which PostgreSQL replaces by their value before it plans
  'src/insights/facts/backfill.ts': ['v.completed_at < COALESCE(${', 'v.id > COALESCE(${', 'u.id > COALESCE(${'],
  // rows and sums that the statement made itself: no table, no policy
  'src/insights/facts/sources/tracking-facts.ts': ['raw.known < COALESCE(l.samples, 0)'],
  'src/insights/reports/datasets/plans.ts': ['b.d0 = COALESCE(a.d0, p.d0)'],
  'src/insights/reports/report-reader.ts': ['COALESCE(sum(${x}), 0) <>', '0) <> COALESCE(sum(${inRow('],
  'src/planning/week-closure.service.ts': [
    'COALESCE(cov.due, 0) > 0',
    'COALESCE(f.completed, 0) > 0',
    'COALESCE(f.planned_to_date, 0) > 0',
  ],
  // one value
  'src/tasks/tasks.service.ts': ['COALESCE(mv.labels'],
  'src/tenancy/operating-days.ts': ['COALESCE( (SELECT h.to_status::text FROM tenant_status_history'],
  // writes the migration of the roles, a few rows
  'scripts/gen-phase11-sql.ts': ['tpl."key" = COALESCE(ro.template_key', 'COALESCE("policy_settings"'],
};
/** Applied migrations cannot change any more; a later one is searched */
const LAST_MIGRATION = 'prisma/migrations/20270303100000_z';

describe('COALESCE beside a comparison: PostgreSQL uses no index for it on a table with row-level security', () => {
  it('is written as a CASE', () => {
    expect(orElse('a.x', 'b.y').sql).toBe('(CASE WHEN a.x IS NULL THEN b.y ELSE a.x END)');
  });

  it('takes columns only, because the first one stands in the statement twice', () => {
    for (const x of ['(SELECT 1)', 'now()', 'lower(a.x)', 'x', 'a.x::text', 'a.x; --'])
      for (const [a, b] of [
        [x, 'a.x'],
        ['a.x', x],
      ] as const)
        expect(() => orElse(a, b), x).toThrow('not a column');
  });

  it('is found in every spelling beside a comparison', () => {
    for (const x of [
      'ON i.id = COALESCE(e.a, w.b)',
      'WHERE i.id=coalesce(\n e.a, w.b)',
      'AND (COALESCE(e.a, w.b) = i.id)',
      'AND COALESCE(f(e.a), w.b)::uuid = i.id',
      'x.id IN (COALESCE(e.a, w.b))',
      'ON ${t}.id = COALESCE(${a}, ${b})',
      'AND i."id" >= COALESCE("a", "b")',
      'ON i.id = COALESCE (e.a, w.b)',
      'WHERE i.id = ANY(COALESCE(e.list, w.list))',
    ])
      expect(compared(x), x).toHaveLength(1);
    for (const x of [
      'SET x = 1, y = COALESCE(a.y, 0)',
      'v := COALESCE(a.y, 0)',
      'SELECT COALESCE(a.y, 0) AS y',
      '(x) => COALESCE(a.y, 0)',
    ])
      expect(compared(x), x).toEqual([]);
  });

  it('stands beside a comparison only where it was looked at', () => {
    const files = globSync(['src/**/*.ts', 'prisma/**/*.{ts,sql}', 'scripts/**/*.{ts,mjs,js,sql}'])
      .filter(
        (f) =>
          !/generated|\.spec\.ts$|or-else\.ts$/.test(f) && !(f.startsWith('prisma/migrations/') && f < LAST_MIGRATION),
      )
      .sort();
    const found = files.flatMap((f) => compared(readFileSync(f, 'utf8')).map((x) => `${f}: ${x}`));
    const known = Object.entries(LOOKED_AT).flatMap(([f, all]) => all.map((x) => `${f}: ${x}`));
    expect(found.filter((x) => !known.some((k) => x.startsWith(k)))).toEqual([]);
    // a second one of the same words, and a place that is gone
    expect(found).toHaveLength(known.length);
    expect(known.filter((k) => !found.some((x) => x.startsWith(k)))).toEqual([]);
  });
});
