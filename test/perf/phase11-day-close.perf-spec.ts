import { FieldMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const N = Number(process.env.PERF_N ?? 10_000);
const DAYS = 14;
/** one run works at most 60 s (§2.6), so this is the time of all runs together */
const CATCH_UP_CEILING_MS = Number(process.env.PERF_DAY_CLOSE_CATCH_UP_CEILING_MS ?? 600_000);
const RUN_CEILING_MS = Number(process.env.PERF_DAY_CLOSE_RUN_CEILING_MS ?? 75_000);

/** PHASE11_CONTRACT §11.2 (B3e): the server was away for two weeks with 10,000 people; every run ends after its minute. */
describeDb(`Phase 11 stress — day close of ${N} people × ${DAYS} days`, () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  }, 240_000);
  afterAll(async () => h?.close());

  it('the missed days are closed, then a holiday changes one of them', async () => {
    const T = await seedTestTenant(h, 'DCPERF');
    const tenantId = T.tenantId;
    await h.owner.$executeRaw`
      INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, created_at, updated_at)
      SELECT gen_random_uuid(), ${tenantId}::uuid, 'P-' || g, 'P ' || g, '8' || lpad(g::text, 9, '0'), '2026-01-01', now()
        FROM generate_series(1, ${N}) g`;
    await h.owner.$executeRaw`
      INSERT INTO user_roles (id, tenant_id, user_id, role_id)
      SELECT gen_random_uuid(), u.tenant_id, u.id, x.role_id
        FROM users u CROSS JOIN (SELECT role_id FROM user_roles WHERE user_id = ${T.userId}::uuid LIMIT 1) x
       WHERE u.tenant_id = ${tenantId}::uuid AND u.employee_code LIKE 'P-%'`;
    const closedThrough = new Date('2026-11-01T00:00:00Z');
    await h.owner.attendanceCloseState.upsert({
      where: { tenantId },
      create: { tenantId, closedThrough },
      update: { closedThrough, refreshFrom: null },
    });
    await h.owner.$executeRawUnsafe('ANALYZE users; ');
    await h.owner.$executeRawUnsafe('ANALYZE user_roles');
    const now = new Date('2026-11-16T06:00:00Z');
    const job = h.app.get(FieldMaintenanceJob);
    const runs: number[] = [];
    let closed = 0;
    let recalculated = 0;
    const run = async () => {
      const t0 = performance.now();
      const r = await job.runTenant(tenantId, { now, only: ['dayCloseCatchUp'] });
      runs.push(Math.round(performance.now() - t0));
      expect(r.stepsFailed).toBeUndefined();
      closed += r.daysCaughtUp ?? 0;
      recalculated += r.rowsRecalculated ?? 0;
      return r;
    };
    while (closed < DAYS && runs.length < 40) await run();
    const [rows] = await h.owner.$queryRaw<{ n: bigint; d: bigint }[]>`
      SELECT count(*) AS n, count(DISTINCT date) AS d FROM attendance_days a JOIN users u ON u.id = a.user_id
       WHERE a.tenant_id = ${tenantId}::uuid AND u.employee_code LIKE 'P-%'`;
    expect([Number(rows!.n), Number(rows!.d)]).toEqual([N * DAYS, DAYS]);
    const catchUp = runs.reduce((a, b) => a + b, 0);

    await h.owner.holiday.create({
      data: { tenantId, date: new Date('2026-11-04T00:00:00Z'), name: 'Holiday', typeCode: 'NATIONAL' },
    });
    const first = runs.length;
    while (recalculated < N && runs.length < first + 10) await run();
    expect(recalculated).toBeGreaterThanOrEqual(N);
    process.stdout.write(
      `[perf] phase11 day close ${N} people × ${DAYS} days: ${catchUp} ms in ${first} runs (longest ${Math.max(...runs)} ms); ` +
        `holiday afterwards ${runs.slice(first).reduce((a, b) => a + b, 0)} ms\n`,
    );
    expect(Math.max(...runs)).toBeLessThan(RUN_CEILING_MS);
    expect(catchUp).toBeLessThan(CATCH_UP_CEILING_MS);
  }, 1_800_000);
});
