import { randomUUID } from 'node:crypto';
import { Prisma } from '../../src/generated/prisma/client.js';
import { addDays } from '../../src/common/dates.js';
import { FieldMaintenanceJob, LeaveAccrualJob, TrackingMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { TrackingService } from '../../src/tracking/tracking.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const N = Number(process.env.PERF_N ?? 10_000);
const SAMPLES = 20;
const CONCURRENCY = Number(process.env.PERF_CONCURRENCY ?? 8);
// ceilings ≈ 3× the measured times (PROGRESS.md, 2026-12-21); overridable for slow CI machines (PERF_<NAME>_CEILING_MS)
const ceiling = (name: string, ms: number) => Number(process.env[`PERF_${name}_CEILING_MS`] ?? ms);
// measured 2026-12-21 at 10 000 employees (embedded PostgreSQL, laptop): GPS ingest 200 000 samples 37–41 s, live map
// 107–111 ms, team live page (depth 2, 200 of 10 000) 186 ms, register month page 28–29 ms. Small read times get a floor
// so scheduler jitter does not fail the run.
const INGEST_CEILING_MS = ceiling('GPS_INGEST', 125_000);
const LIVE_CEILING_MS = ceiling('LIVE_MAP', 400);
const REGISTER_CEILING_MS = ceiling('REGISTER', 250);
const TEAM_CEILING_MS = ceiling('TEAM_LIVE', 600);
// review M14: field jobs at N employees (chunked set-based steps). Measured 2026-12-22 — see PROGRESS.md.
const OFFLINE_CEILING_MS = ceiling('OFFLINE_ALERTS', 30_000);
const SUMMARIES_CEILING_MS = ceiling('SUMMARIES', 90_000);
const AUTO_CHECKOUT_CEILING_MS = ceiling('AUTO_CHECKOUT', 60_000);
const DAY_CLOSE_CEILING_MS = ceiling('DAY_CLOSE', 90_000);
const ACCRUAL_CEILING_MS = ceiling('ACCRUAL', 30_000);

/**
 * PHASE9_CONTRACT §10.11 perf (module 11): GPS ingest of N batches × 20 samples through the real ingest path (consent,
 * work window, filters, partitioned insert, latest position), the live map read for N people, an attendance register
 * month page (200 people of N) and the team live tree page. People / check-ins / consents are inserted in bulk SQL; the
 * measured times are printed and recorded in PROGRESS.md.
 */
describeDb('Phase 9 stress — GPS ingest, live map, attendance register at 10 000 employees', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  const times: Record<string, number> = {};
  const time = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    process.stdout.write(`[perf] phase9 ${label} …\n`);
    const t0 = performance.now();
    const out = await fn();
    times[label] = Math.round(performance.now() - t0);
    return out;
  };
  let tid = '';
  let ids: string[] = [];

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9PERF');
    tid = A.tenantId;
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tid } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Prisma.InputJsonObject>;
    await h.owner.tenant.update({
      where: { id: tid },
      data: {
        policyDefaults: {
          ...pd,
          gps: {
            ...(pd.gps ?? {}),
            trackingDays: 'ALL_DAYS',
            trackingStart: '00:00',
            trackingEnd: '23:59',
            workWindowOnly: true,
            periodicMinutes: 5,
          },
        },
      },
    });
    // one real consent (current disclosure + policy hash) copied to every perf employee
    const field = await login(h, A.code);
    const cfg = (await h.http().get('/api/v1/mobile/tracking/config').set(field.headers).expect(200)).body.data as {
      consent: { disclosureVersion: string; policyHash: string };
    };
    await h
      .http()
      .post('/api/v1/mobile/tracking/consent')
      .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
      .send({ disclosureVersion: cfg.consent.disclosureVersion, policyHash: cfg.consent.policyHash })
      .expect(200);
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: tid, key: 'FIELD_EMPLOYEE' } });
    const checkIn = new Date(Date.now() - 3 * 3_600_000);
    await time('seedPeople', async () => {
      await h.owner.$executeRaw`
        INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, reports_to_user_id, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, 'PG-' || g, 'Perf ' || g, '5' || lpad(g::text, 9, '0'),
               ${A.managerId}::uuid, now()
          FROM generate_series(1, ${N}) g`;
      await h.owner.$executeRaw`
        INSERT INTO user_roles (id, tenant_id, user_id, role_id)
        SELECT gen_random_uuid(), ${tid}::uuid, id, ${role.id}::uuid FROM users
         WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'PG-%'`;
      await h.owner.$executeRaw`
        INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
        SELECT gen_random_uuid(), ${tid}::uuid, 'ORG_REPORTING', ${A.nodeIds.ORG_REPORTING!.team}::uuid, id, true,
               DATE '2026-01-01'
          FROM users WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'PG-%'`;
      await h.owner.$executeRaw`
        INSERT INTO attendance_days (id, tenant_id, user_id, date, check_in_at, check_in_lat, check_in_lng, updated_at)
        SELECT gen_random_uuid(), ${tid}::uuid, id, ${A.today}::date, ${checkIn}, 19.99, 73.78, now()
          FROM users WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'PG-%'`;
      await h.owner.$executeRaw`
        INSERT INTO location_disclosure_acceptances (id, tenant_id, user_id, disclosure_version, policy_hash)
        SELECT gen_random_uuid(), ${tid}::uuid, id, ${cfg.consent.disclosureVersion}, ${cfg.consent.policyHash}
          FROM users WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'PG-%'`;
    });
    ids = (
      await h.owner.user.findMany({
        where: { tenantId: tid, employeeCode: { startsWith: 'PG-' } },
        select: { id: true },
        orderBy: { employeeCode: 'asc' },
      })
    ).map((u) => u.id);
    // planner statistics after the bulk insert, as autovacuum would in production (same as the Phase 5–8 perf specs);
    // without it a run that follows the other perf specs planned the live map from stale row counts (> 10 min)
    await h.owner.$executeRawUnsafe(
      'ANALYZE users, user_roles, node_user_assignments, attendance_days, location_disclosure_acceptances',
    );
  });
  afterAll(async () => {
    process.stdout.write(`[perf] Phase 9 field timings (ms, N=${N}): ${JSON.stringify(times)}\n`);
    await h?.close();
  });

  it(`GPS ingest: ${N} batches × ${SAMPLES} samples (real ingest path, ${CONCURRENCY} at a time)`, async () => {
    const svc = h.app.get(TrackingService);
    const start = Date.now() - 2 * 3_600_000;
    let stored = 0;
    let next = 0;
    await time('gpsIngest', async () => {
      const worker = async () => {
        while (next < ids.length) {
          const i = next++;
          const userId = ids[i]!;
          const r = await svc.ingest(
            { tenantId: tid, tenantCode: A.code, userId, sessionId: randomUUID() },
            {
              batchId: randomUUID(),
              deviceTime: new Date().toISOString(),
              samples: Array.from({ length: SAMPLES }, (_, k) => ({
                recordedAt: new Date(start + k * 5 * 60_000).toISOString(),
                lat: 19.99 + (i % 100) * 0.001 + k * 0.0004,
                lng: 73.78 + Math.floor(i / 100) * 0.001 + k * 0.0004,
                accuracyM: 12,
                batteryPct: 80,
                trigger: 'PERIODIC' as const,
              })),
            },
          );
          stored += r.stored;
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    });
    // review L14: every sample is inside the work window, accurate, plausible and unique → all stored
    expect(stored).toBe(N * SAMPLES);
    expect(await h.owner.locationLatest.count({ where: { tenantId: tid } })).toBeGreaterThanOrEqual(N);
    expect(times.gpsIngest).toBeLessThan(INGEST_CEILING_MS);
  });

  it(`live map for ${N} people; team live tree page; attendance register month page (200 of ${N})`, async () => {
    await h.owner.$executeRawUnsafe('ANALYZE location_samples, location_latest, location_daily_summaries');
    const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const mgr = await webLogin(h, A.code, '9876543211');
    const get = (path: string, s: { headers: Record<string, string> }) =>
      h.http().get(`/api/v1${path}`).set(s.headers).expect(200);
    const live = (await time('liveMap', () => get('/admin/tracking/live', admin))).body.data as unknown[];
    expect(live.length).toBeGreaterThan(1000);
    const team = (await time('teamLive', () => get('/admin/team/live?depth=2&pageSize=200', mgr))).body.data as {
      total: number;
    };
    expect(team.total).toBeGreaterThanOrEqual(N);
    const from = `${A.today.slice(0, 8)}01`;
    const reg = await time('registerMonthPage', () =>
      get(`/admin/attendance/register?from=${from}&to=${A.today}&pageSize=200`, admin),
    );
    expect(reg.body.pagination.total).toBeGreaterThanOrEqual(N);
    expect(times.liveMap).toBeLessThan(LIVE_CEILING_MS);
    expect(times.teamLive).toBeLessThan(TEAM_CEILING_MS);
    expect(times.registerMonthPage).toBeLessThan(REGISTER_CEILING_MS);
  });
  it(`field jobs at ${N} employees: offline alerts, daily summaries, auto check-out, day close, leave accrual`, async () => {
    const pg = Prisma.sql`SELECT id FROM users WHERE tenant_id = ${tid}::uuid AND employee_code LIKE 'PG-%'`;
    const count = async (q: Prisma.Sql) => Number((await h.owner.$queryRaw<{ n: bigint }[]>(q))[0]!.n);
    const field = h.app.get(FieldMaintenanceJob);
    // offline alerts: 40 minutes on, every checked-in employee's last sample (25 min old at ingest) is > 30 min old
    const later = new Date(Date.now() + 40 * 60_000);
    const off = await time('offlineAlerts', () =>
      field.runTenant(tid, { only: ['offlineAlerts'], now: later, day: A.today }),
    );
    expect(off.offline).toBe(N);
    // daily summaries of today's samples (run as of tomorrow: "yesterday" = today)
    const sum = await time('summaries', () =>
      h.app.get(TrackingMaintenanceJob).runTenant(tid, { only: ['summaries'], day: addDays(A.today, 1) }),
    );
    expect(sum.summaries).toBeGreaterThanOrEqual(N);
    expect(
      await count(Prisma.sql`SELECT count(*) AS n FROM location_daily_summaries
                              WHERE date = ${A.today}::date AND user_id IN (${pg})`),
    ).toBe(N);
    // auto check-out of every open day (as of two days later: all due)
    const auto = await time('autoCheckout', () =>
      field.runTenant(tid, { only: ['autoCheckout'], now: new Date(Date.now() + 2 * 86_400_000) }),
    );
    expect(auto.autoCheckedOut).toBeGreaterThanOrEqual(N);
    expect(
      await count(Prisma.sql`SELECT count(*) AS n FROM attendance_days
                              WHERE date = ${A.today}::date AND check_out_at IS NULL AND user_id IN (${pg})`),
    ).toBe(0);
    // day close of the three previous days: one ABSENT / WEEKLY_OFF / HOLIDAY row per employee and day
    // (rows are only made for days after an employee joined: the seeded people joined a month ago)
    await h.owner.$executeRaw`UPDATE users SET created_at = now() - interval '30 days' WHERE id IN (${pg})`;
    const closeDay = await time('dayClose', () =>
      field.runTenant(tid, { only: ['dayClose'], day: A.today, hhmm: '00:00' }),
    );
    expect(closeDay.daysClosed).toBeGreaterThanOrEqual(3 * N);
    expect(
      await count(Prisma.sql`SELECT count(*) AS n FROM attendance_days
                              WHERE date BETWEEN ${addDays(A.today, -3)}::date AND ${addDays(A.today, -1)}::date
                                AND deleted_at IS NULL AND user_id IN (${pg})`),
    ).toBe(3 * N);
    // leave accrual of the month (set-based): one ACCRUAL row per employee and accruing type
    const first = `${A.today.slice(0, 7)}-01`;
    const acc = await time('accrual', () =>
      h.app.get(LeaveAccrualJob).runTenant(tid, { only: ['accrual'], day: first }),
    );
    const { k } = (
      await h.owner.$queryRaw<{ k: bigint }[]>`
      SELECT count(DISTINCT type_code) AS k FROM leave_accruals WHERE kind = 'ACCRUAL' AND user_id IN (${pg})`
    )[0]!;
    expect(Number(k)).toBeGreaterThan(0);
    expect(
      await count(Prisma.sql`SELECT count(*) AS n FROM leave_accruals WHERE kind = 'ACCRUAL' AND user_id IN (${pg})`),
    ).toBe(N * Number(k));
    expect(acc.accrued).toBeGreaterThanOrEqual(N * Number(k));
    expect(times.offlineAlerts).toBeLessThan(OFFLINE_CEILING_MS);
    expect(times.summaries).toBeLessThan(SUMMARIES_CEILING_MS);
    expect(times.autoCheckout).toBeLessThan(AUTO_CHECKOUT_CEILING_MS);
    expect(times.dayClose).toBeLessThan(DAY_CLOSE_CEILING_MS);
    expect(times.accrual).toBeLessThan(ACCRUAL_CEILING_MS);
  });
});
