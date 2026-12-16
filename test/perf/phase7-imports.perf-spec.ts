import { ImportRunner } from '../../src/imports/import-runner.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';

/**
 * BUILD_GUIDE Phase 7 exit: 10 000 employees imported as a background job (CSV → 202 → runner) with a correct
 * error report and an idempotent re-import (UNCHANGED, never duplicated). The measured times are printed and
 * recorded in PROGRESS.md; thresholds are generous ceilings.
 */
describeDb('Phase 7 stress — bulk imports', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  const times: Record<string, number> = {};
  const time = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const out = await fn();
    times[label] = Math.round(performance.now() - t0);
    return out;
  };
  const get = (path: string) => h.http().get(`${api}/admin${path}`).set(admin.headers);
  const upload = (kind: string, csv: string, q: string) =>
    h
      .http()
      .post(`${api}/admin/imports/${kind}?${q}`)
      .set(admin.headers)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from(csv));
  const run = async (kind: string, csv: string, q: string) => {
    const job = (await upload(kind, csv, q).expect(202)).body.data as { id: string };
    await h.app.get(ImportRunner).idle();
    return (await get(`/imports/${job.id}`).expect(200)).body.data as Record<string, unknown> & { id: string };
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'PF7');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'max_users', limitValue: 20_000, reason: 'perf' },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
  });
  afterAll(async () => {
    process.stderr.write(`\n[perf] Phase 7 imports (ms): ${JSON.stringify(times)}\n`);
    await h.close();
  });

  it('10 000 employees: background import, error report, idempotent re-import', async () => {
    const N = 10_000;
    const BAD = 25; // every 400th row has an invalid mobile
    const depts = ['SALES', 'MARKETING', 'OPERATIONS', 'SERVICE'];
    const lines = ['employee_code,name,mobile,roles,department,designation,joining_date,territory_code,team_code'];
    for (let i = 1; i <= N; i++) {
      const mobile = i % 400 === 0 ? '123' : `9${String(100_000_000 + i).slice(-9)}`;
      const terr = i % 10 === 0 ? 'NSK' : '';
      lines.push(
        `PF-${String(i).padStart(5, '0')},Person ${i},${mobile},FIELD_EMPLOYEE,${depts[i % 4]},SALES_EXECUTIVE,2026-0${(i % 9) + 1}-01,${terr},`,
      );
    }
    const csv = lines.join('\n') + '\n';
    const job = await time('employees.import10k', () => run('employee', csv, 'fileName=emp10k.csv&mode=COMMIT'));
    expect(job).toMatchObject({
      status: 'DONE',
      totalRows: N,
      createdCount: N - BAD,
      invalidRows: BAD,
      failedCount: 0,
    });
    expect(await h.owner.user.count({ where: { tenantId: A.tenantId, employeeCode: { startsWith: 'PF-' } } })).toBe(
      N - BAD,
    );
    expect(
      await h.owner.nodeUserAssignment.count({
        where: { tenantId: A.tenantId, treeKey: 'TERRITORY', nodeId: A.nodeIds.TERRITORY!.city, isPrimary: true },
      }),
    ).toBe(N / 10 - BAD + 1);
    const report = await time('employees.errorReport', () => get(`/imports/${job.id}/errors.csv`).expect(200));
    const rl = report.text.trim().split(/\r?\n/);
    expect(rl).toHaveLength(BAD + 1);
    expect(rl.slice(1).every((l) => l.includes('mobile,INVALID_MOBILE'))).toBe(true);
    expect(rl[1]!.startsWith('401,pf-00400,')).toBe(true);

    const again = await time('employees.reimport10k', () => run('employee', csv, 'fileName=emp10k.csv&mode=COMMIT'));
    expect(again).toMatchObject({ status: 'DONE', createdCount: 0, updatedCount: 0, unchangedCount: N - BAD });
    expect(await h.owner.user.count({ where: { tenantId: A.tenantId, employeeCode: { startsWith: 'PF-' } } })).toBe(
      N - BAD,
    );
    expect(times['employees.import10k']).toBeLessThan(540_000);
  });
});
