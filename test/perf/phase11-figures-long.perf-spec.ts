import { addDays, type IsoDay } from '../../src/common/dates.js';
import { calculatedDays } from '../../src/insights/kpi/figure-period.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { LEAD, PEOPLE, yearOrg } from './year-build.js';

const RUNS = Number(process.env.PERF_RUNS ?? 3);
const LIMIT = Number(process.env.PERF_LONG_CEILING_MS ?? 5_000);
const TEN = [
  'planned_visits',
  'completed_visits',
  'visit_adherence_pct',
  'missed_visits',
  'pending_visits',
  'productive_visit_pct',
  'distance_travelled',
  'tracking_compliance_pct',
  'unplanned_visits',
  'task_completion_pct',
];

/**
 * Long periods (PHASE11_CONTRACT §11.1, security review S1): a year of 5 000 people for the organization and for a
 * manager whose node is the whole organization, by month, week and day, with location data and comparison, and coverage
 * that is calculated from the visits (no week or month is stored). The contract gives no time for these; a request is
 * cut after 15 s, so the slowest of three must stay well below. Everybody stands on one node.
 */
describeDb(`Phase 11 stress — a year of ${PEOPLE} people`, () => {
  let h: Harness;
  let today: IsoDay;
  const who: Record<string, WebSession> = {};
  const log = (s: string) => process.stdout.write(`[perf] phase11 long ${s}\n`);

  beforeAll(async () => {
    h = await createHarness();
    const o = await yearOrg(h);
    today = o.today;
    who.organization = await webLogin(h, o.code, o.adminEmail, DEMO_PASSWORD);
    who.manager = await webLogin(h, o.code, LEAD, DEMO_PASSWORD);
    log(o.built);
  }, 1_800_000);
  afterAll(async () => {
    await h?.close();
  });

  const year = () => ({ from: addDays(today, -365), to: today });
  const month = () => ({ from: addDays(today, -30), to: addDays(today, -1) });
  const byDistance = { by: 'PEOPLE', sort: { by: 'VALUE', code: 'distance_travelled', dir: 'DESC' } };
  const cases: [string, 'values' | 'breakdown', () => object][] = [
    ['10 figures of a year', 'values', () => ({ codes: TEN, period: year() })],
    ['a year by month', 'values', () => ({ codes: TEN, period: year(), bucket: 'MONTH' })],
    ['a year by week, compared', 'values', () => ({ codes: TEN, period: year(), bucket: 'WEEK', compare: 'PREVIOUS' })],
    [
      '92 days by day',
      'values',
      () => ({ codes: TEN, period: { from: addDays(today, -91), to: today }, bucket: 'DAY' }),
    ],
    ['a year of days', 'breakdown', () => ({ codes: TEN, period: year(), by: 'DAY' })],
    [
      'people of a month by distance',
      'breakdown',
      () => ({ codes: TEN, period: month(), ...byDistance, compare: 'PREVIOUS' }),
    ],
    [
      'people of a year by distance',
      'breakdown',
      () => ({ codes: TEN, period: year(), ...byDistance, compare: 'PREVIOUS' }),
    ],
    ['coverage of a year', 'values', () => ({ codes: ['coverage_pct'], period: year() })],
    // the longest ones that are answered; a longer one is 400 with this length (P11-K71)
    ...(['MONTH', 'WEEK'] as const).map((bucket): (typeof cases)[number] => [
      `coverage of ${calculatedDays(bucket, 1)!} days by ${bucket.toLowerCase()}`,
      'values',
      () => ({
        codes: ['coverage_pct'],
        period: { from: addDays(today, 1 - calculatedDays(bucket, 1)!), to: today },
        bucket,
      }),
    ]),
  ];
  const slow: string[] = [];
  describe.each(['organization', 'manager'])('%s', (name) => {
    it.each(cases)('%s', async (what, route, body) => {
      const ms: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const t0 = performance.now();
        const r = await h.http().post(`/api/v1/kpis/${route}`).set(who[name]!.headers).send(body());
        ms.push(Math.round(performance.now() - t0));
        if (r.status !== 200) slow.push(`${name} ${what}: ${r.status}`);
      }
      const max = Math.max(...ms);
      log(`${name}, ${what}: ${ms.join(' / ')} ms, limit ${LIMIT}`);
      expect(slow.filter((x) => x.startsWith(`${name} ${what}:`))).toEqual([]);
      expect(max).toBeLessThanOrEqual(LIMIT);
    });
  });
});
