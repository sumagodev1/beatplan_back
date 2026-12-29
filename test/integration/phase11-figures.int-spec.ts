import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { addKpiFixB3c, buildKpiFix, FIX, type KpiFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Value = {
  code: string;
  value: string | null;
  reason?: string;
  numerator?: string;
  denominator?: string;
  [k: string]: unknown;
};
type Figures = { subject: object; period: object; items: Value[]; omitted: { code: string; reason: string }[] };

/**
 * POST /kpis/values (PHASE11_CONTRACT §8.2a) on KPI-FIX: the expected numbers are typed from §2.10, never calculated
 * here. The clock of the server stands at Monday 2027-01-11 10:00 in Kolkata.
 */
describeDb('Phase 11 B4a — figures of KPI-FIX over HTTP (§2.10, §8.2a)', () => {
  let h: Harness;
  let f: KpiFix;
  let admin: WebSession;

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KFV',
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, _m, path, body) =>
        h
          .http()
          .post(`/api/v1${path}`)
          .set({ ...s.headers, 'Idempotency-Key': crypto.randomUUID() })
          .send(body),
    );
    await addKpiFixB3c(h, f);
    await h.app
      .get(InsightsFactsJob)
      .runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));
    admin = await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD);
  }, 180_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  const post = (body: object, s: WebSession = admin) =>
    h
      .http()
      .post('/api/v1/kpis/values')
      .set(s.headers)
      .send({ period: { from: FIX.from, to: FIX.to }, ...body });
  const figures = async (body: object, s?: WebSession): Promise<Figures> => {
    const r = await post(body, s);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Figures;
  };

  it('one figure of one person: the value with its parts, unit, period and names', async () => {
    const r = await figures({ codes: ['visit_adherence_pct'], subject: { kind: 'USER', id: f.users.A } });
    expect(r.subject).toMatchObject({ kind: 'USER', id: f.users.A, name: 'Person A' });
    expect(r.period).toMatchObject({ from: FIX.from, to: FIX.to, running: false, closed: false });
    expect(r.omitted).toEqual([]);
    expect(r.items).toEqual([
      expect.objectContaining({
        code: 'visit_adherence_pct',
        unit: 'PERCENT',
        direction: 'UP',
        value: '66.67',
        numerator: '6.00',
        denominator: '9.00',
      }),
    ]);
  });

  it.each([
    [
      'A',
      { adherence: '66.67', productive: '62.50', coverage: '71.43', attendance: '80.00', km: '40.00', cost: '68.81' },
    ],
    [
      'B',
      { adherence: '50.00', productive: '33.33', coverage: '50.00', attendance: '60.00', km: '26.50', cost: '40.00' },
    ],
    [
      'C',
      { adherence: '62.50', productive: '50.00', coverage: '80.00', attendance: '80.00', km: '25.13', cost: '50.00' },
    ],
    [
      'north',
      { adherence: '63.16', productive: '57.14', coverage: '63.64', attendance: '76.92', km: '86.50', cost: '62.89' },
    ],
    [
      'south',
      { adherence: '50.00', productive: '33.33', coverage: '80.00', attendance: '50.00', km: '5.13', cost: '30.00' },
    ],
    [
      'root',
      { adherence: '60.87', productive: '52.94', coverage: '68.75', attendance: '73.33', km: '91.63', cost: '57.09' },
    ],
  ] as const)('§2.10 for %s, the team of the day and ties away from zero', async (who, want) => {
    const subject =
      who in f.users ? { kind: 'USER', id: f.users[who as 'A'] } : { kind: 'NODE', id: f.nodes[who as 'north'] };
    const codes = {
      adherence: 'visit_adherence_pct',
      productive: 'productive_visit_pct',
      coverage: 'coverage_pct',
      attendance: 'attendance_pct',
      km: 'distance_travelled',
      cost: 'expense_per_visit',
    };
    const r = await figures({ codes: Object.values(codes), subject });
    const got = Object.fromEntries(
      Object.entries(codes).map(([k, code]) => [k, r.items.find((x) => x.code === code)?.value]),
    );
    expect(got).toEqual(want);
  });

  it('a person of another organization, and an unknown figure', async () => {
    const T = await seedTestTenant(h, 'KFO');
    const other = await h.owner.user.findFirstOrThrow({ where: { tenantId: T.tenantId } });
    expect((await post({ codes: ['distance_travelled'], subject: { kind: 'USER', id: other.id } })).status).toBe(404);
    const r = await post({ codes: ['no_such_kpi'], subject: { kind: 'ORG' } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('UNKNOWN_KPI');
  });
});
