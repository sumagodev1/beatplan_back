import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { dayToDate } from '../../src/common/dates.js';

const api = '/api/v1';

describeDb('Phase 7 — employees, teams, employee territories, employee import (§2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const send = (method: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession = admin) =>
    h.http()[method](`${api}/admin${path}`).set(s.headers).send(body);
  const upload = (csv: string, q: string, s: WebSession = admin) =>
    h
      .http()
      .post(`${api}/admin/imports/employee?${q}`)
      .set(s.headers)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from(csv));
  const waitJob = async (id: string) => {
    await h.app.get(ImportRunner).idle();
    return (await get(`/imports/${id}`).expect(200)).body.data as Record<string, unknown>;
  };
  const terr = () => A.nodeIds.TERRITORY!;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P7P');
    B = await seedTestTenant(h, 'P7Q');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  let empId = '';
  let teamId = '';

  it('teams: create, duplicate code, list, edit with version', async () => {
    const t = (
      await send('post', '/teams', {
        code: 'T-NORTH',
        name: 'North field team',
        territoryNodeId: terr().city,
        reason: 'Setup',
      }).expect(200)
    ).body.data;
    expect(t).toMatchObject({ code: 'T-NORTH', memberCount: 0, active: true, version: 1 });
    expect(t.territory.nodeId).toBe(terr().city);
    teamId = t.id;
    const dup = await send('post', '/teams', { code: 't-north', name: 'x', reason: 'x' }).expect(409);
    expect(dup.body.error.code).toBe('DUPLICATE');
    const bad = await send('post', '/teams', {
      code: 'T-BAD',
      name: 'x',
      territoryNodeId: A.nodeIds.ORG_REPORTING!.root,
      reason: 'x',
    }).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'territoryNodeId', code: 'NOT_A_TERRITORY_NODE' });
    const u = (
      await send('patch', `/teams/${teamId}`, { name: 'North team', version: 1, reason: 'Rename' }).expect(200)
    ).body.data;
    expect(u).toMatchObject({ name: 'North team', version: 2 });
    await send('patch', `/teams/${teamId}`, { name: 'x', version: 1, reason: 'x' }).expect(409);
    expect((await get('/teams?search=north').expect(200)).body.data.map((x: { id: string }) => x.id)).toEqual([teamId]);
    await get(`/teams/${teamId}`, adminB).expect(404);
  });

  it('employees: create with automatic code, profile, territories, team; validation; list filters; detail', async () => {
    const next = (await get('/employees/next-code').expect(200)).body.data;
    expect(next.employeeCode).toBe('EMP-0001');
    const bad = await send('post', '/employees', {
      name: 'Asha Patil',
      mobile: '9822000101',
      roleKeys: ['FIELD_EMPLOYEE'],
      profile: { departmentCode: 'NOPE' },
    }).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'profile.departmentCode', code: 'NOT_IN_LIST' });
    const e = (
      await send('post', '/employees', {
        name: 'Asha Patil',
        mobile: '9822000101',
        email: 'asha@example.test',
        roleKeys: ['FIELD_EMPLOYEE'],
        profile: {
          departmentCode: 'SALES',
          designationCode: 'SALES_EXECUTIVE',
          gradeCode: 'G1',
          employmentTypeCode: 'PROBATION',
          joiningDate: '2026-11-02',
        },
        placement: { nodeId: A.nodeIds.ORG_REPORTING!.mgr },
        territories: { primaryNodeId: terr().city, additionalNodeIds: [terr().state] },
        teamId,
        customData: {},
        reason: 'New joiner',
      }).expect(200)
    ).body.data;
    empId = e.id;
    expect(e).toMatchObject({
      employeeCode: 'EMP-0001',
      departmentCode: 'SALES',
      designationCode: 'SALES_EXECUTIVE',
      joiningDate: '2026-11-02',
      team: { id: teamId },
      territory: { nodeId: terr().city },
      status: 'ACTIVE',
      correctionOpen: false,
    });
    expect(e.territories).toHaveLength(2);
    expect(e.territories.find((t: { isPrimary: boolean }) => !t.isPrimary).nodeId).toBe(terr().state);
    expect(e.teams).toHaveLength(1);
    expect(e.roles.map((r: { key: string }) => r.key)).toEqual(['FIELD_EMPLOYEE']);
    expect((await get('/employees/next-code').expect(200)).body.data.employeeCode).toBe('EMP-0002');
    const hist = await h.owner.employeeStatusHistory.findMany({ where: { userId: empId } });
    expect(hist.map((x) => x.toStatus)).toEqual(['ACTIVE']);

    const dupMobile = await send('post', '/employees', {
      name: 'Other',
      mobile: '9822000101',
      roleKeys: ['FIELD_EMPLOYEE'],
    }).expect(409);
    expect(dupMobile.body.error.code).toBe('DUPLICATE');
    const dupCode = await send('post', '/employees', {
      employeeCode: 'emp-0001',
      name: 'Other',
      mobile: '9822000199',
      roleKeys: ['FIELD_EMPLOYEE'],
    }).expect(409);
    expect(dupCode.body.error.details.field).toBe('employeeCode');

    const list = await get('/employees?departmentCode=SALES&pageSize=50').expect(200);
    expect(list.body.data.map((x: { id: string }) => x.id)).toContain(empId);
    const byTeam = (await get(`/employees?teamId=${teamId}`).expect(200)).body.data;
    expect(byTeam.map((x: { id: string }) => x.id)).toEqual([empId]);
    const byNode = (await get(`/employees?territoryNodeId=${terr().city}`).expect(200)).body.data;
    expect(byNode.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([empId, A.userId]));
    expect((await get('/employees?search=asha').expect(200)).body.data).toHaveLength(1);
    expect((await get(`/teams/${teamId}`).expect(200)).body.data.memberCount).toBe(1);

    await get(`/employees/${empId}`, adminB).expect(404);
    expect((await get('/employees?search=asha', adminB).expect(200)).body.data).toHaveLength(0);
  });

  it('employees: edit with version + audit; territories PUT keeps history', async () => {
    const d = (await get(`/employees/${empId}`).expect(200)).body.data;
    const u = (
      await send('patch', `/employees/${empId}`, {
        profile: { designationCode: 'SENIOR_SALES_EXECUTIVE', gradeCode: null },
        version: d.version,
        reason: 'Promotion',
      }).expect(200)
    ).body.data;
    expect(u).toMatchObject({ designationCode: 'SENIOR_SALES_EXECUTIVE', gradeCode: null, version: d.version + 1 });
    const stale = await send('patch', `/employees/${empId}`, { name: 'x', version: d.version, reason: 'x' }).expect(
      409,
    );
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    const audit = await h.owner.auditLog.findFirst({
      where: { tenantId: A.tenantId, action: 'employee.updated', entityId: empId },
    });
    expect(audit?.reason).toBe('Promotion');

    // primary city → state; additional none (state was additional: ended first, then becomes primary)
    const t = (
      await send('put', `/employees/${empId}/territories`, {
        primaryNodeId: terr().state,
        additionalNodeIds: [],
        reason: 'Moved up',
      }).expect(200)
    ).body.data;
    expect(t.current.filter((x: { effectiveTo: string | null }) => !x.effectiveTo)).toEqual([
      expect.objectContaining({ nodeId: terr().state, isPrimary: true }),
    ]);
    const all = (await get(`/employees/${empId}/territories?history=true`).expect(200)).body.data.history;
    // same-day changes cancel the rows of today (effective_to = the day before the start); every row is kept
    expect(all.filter((x: { effectiveTo: string | null }) => !x.effectiveTo)).toHaveLength(1);
    expect(await h.owner.nodeUserAssignment.count({ where: { userId: empId, treeKey: 'TERRITORY' } })).toBe(3);
    const bad = await send('put', `/employees/${empId}/territories`, {
      primaryNodeId: A.nodeIds.ORG_REPORTING!.mgr,
      additionalNodeIds: [],
      reason: 'x',
    }).expect(400);
    expect(bad.body.error.details[0].code).toBe('NOT_A_TERRITORY_NODE');
  });

  it('teams: members add / remove, one primary team at a time, history kept', async () => {
    const t2 = (await send('post', '/teams', { code: 'T-SOUTH', name: 'South team', reason: 'Setup' }).expect(200)).body
      .data;
    await send('post', `/teams/${t2.id}/members`, { add: [{ userId: empId }], reason: 'Move' }).expect(200);
    const m1 = (await get(`/teams/${teamId}/members`).expect(200)).body.data;
    // started today and moved today: the first membership started before today? it started today → removed
    expect(
      m1.filter((m: { userId: string; effectiveTo: string | null }) => m.userId === empId && !m.effectiveTo),
    ).toEqual([]);
    const m2 = (await get(`/teams/${t2.id}/members`).expect(200)).body.data;
    expect(m2).toEqual([expect.objectContaining({ userId: empId, isPrimary: true, effectiveTo: null })]);
    await send('post', `/teams/${t2.id}/members`, { remove: [empId], reason: 'Left' }).expect(200);
    expect((await get(`/teams/${t2.id}/members`).expect(200)).body.data).toEqual([]);
    const past = await send('post', `/teams/${t2.id}/members`, {
      add: [{ userId: empId }],
      effectiveFrom: '2020-01-01',
      reason: 'x',
    }).expect(400);
    expect(past.body.error.details[0].code).toBe('IN_PAST');
  });

  it('mobile: /auth/me employeeProfile; profile confirm with correction → admin resolves', async () => {
    const s = await login(h, A.code);
    const me = (await h.http().get(`${api}/auth/me`).set(s.headers).expect(200)).body.data;
    expect(me.employeeProfile).toMatchObject({
      territory: { nodeId: terr().city },
      correctionRequest: null,
    });
    const c = (
      await h
        .http()
        .patch(`${api}/mobile/profile/confirm`)
        .set(s.headers)
        .send({ correction: { fields: ['designationCode', 'manager'], note: 'I report to Sneha' } })
        .expect(200)
    ).body.data;
    expect(c.correctionRequest).toMatchObject({ fields: ['designationCode', 'manager'], status: 'OPEN' });
    const open = (await get('/employees?correctionOpen=true').expect(200)).body.data;
    expect(open.map((x: { id: string }) => x.id)).toEqual([A.userId]);
    const r = (
      await send('post', `/employees/${A.userId}/correction/resolve`, { resolution: 'Fixed', reason: 'HR' }).expect(200)
    ).body.data;
    expect(r).toMatchObject({ status: 'RESOLVED', resolution: 'Fixed' });
    await send('post', `/employees/${A.userId}/correction/resolve`, { resolution: 'x', reason: 'x' }).expect(409);
    const me2 = (await h.http().get(`${api}/auth/me`).set(s.headers).expect(200)).body.data;
    expect(me2.employeeProfile.correctionRequest.status).toBe('RESOLVED');
  });

  it('employee import: validation, error report, create + update, idempotent re-import, row failure isolated', async () => {
    const tpl = (await get('/imports/templates/employee').expect(200)).body.data;
    expect(tpl).toMatchObject({ kind: 'EMPLOYEE', keyColumn: 'employee_code', permission: 'employee.record.import' });
    const field = await h.owner.user.findUniqueOrThrow({ where: { id: A.userId } });
    const csv =
      'employee_code,name,mobile,email,roles,department,designation,joining_date,territory_code,team_code\n' +
      'IMP-1,Kiran Jadhav,9822100001,,FIELD_EMPLOYEE,SALES,SALES_EXECUTIVE,2026-12-01,NSK,T-NORTH\n' +
      'IMP-2,Meena Shah,+91 98221 00002,meena@example.test,FIELD_EMPLOYEE,SALES,,01/12/2026,,\n' +
      'IMP-3,Bad Mobile,12345,,FIELD_EMPLOYEE,,,,,\n' +
      'IMP-4,Bad Role,9822100004,,NOPE,,,,,\n' +
      'IMP-1,Dup Code,9822100005,,FIELD_EMPLOYEE,,,,,\n' +
      `${field.employeeCode},${field.name},${field.mobile},,FIELD_EMPLOYEE,SALES,MERCHANDISER,,,\n` +
      'IMP-7,Taken Mobile,9822000101,,FIELD_EMPLOYEE,,,,,\n';
    const job = (await upload(csv, 'fileName=emp.csv&mode=PREVIEW').expect(202)).body.data;
    const pv = await waitJob(job.id);
    expect(pv).toMatchObject({ status: 'PREVIEW_READY', validRows: 3, invalidRows: 4 });
    expect(await h.owner.user.count({ where: { tenantId: A.tenantId, employeeCode: 'IMP-1' } })).toBe(0);
    const inv = (await get(`/imports/${job.id}/rows?status=INVALID`).expect(200)).body.data;
    expect(inv.map((r: { rowNo: number; errors: { code: string }[] }) => [r.rowNo, r.errors[0]!.code])).toEqual([
      [4, 'INVALID_MOBILE'],
      [5, 'NOT_FOUND'],
      [6, 'DUPLICATE_IN_FILE'],
      [8, 'DUPLICATE'],
    ]);
    await h.http().post(`${api}/admin/imports/${job.id}/commit`).set(admin.headers).send({}).expect(202);
    const done = await waitJob(job.id);
    expect(done).toMatchObject({ status: 'DONE', createdCount: 2, updatedCount: 1, invalidRows: 4 });
    const k1 = await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, employeeCode: 'IMP-1' } });
    const p1 = await h.owner.employeeProfile.findFirstOrThrow({ where: { userId: k1.id } });
    expect(p1).toMatchObject({ departmentCode: 'SALES', designationCode: 'SALES_EXECUTIVE' });
    const d1 = (await get(`/employees/${k1.id}`).expect(200)).body.data;
    expect(d1).toMatchObject({ territory: { code: 'NSK' }, team: { id: teamId } });
    const k2 = await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, employeeCode: 'IMP-2' } });
    expect(k2.mobile).toBe('9822100002');
    const pf = await h.owner.employeeProfile.findFirstOrThrow({ where: { userId: A.userId } });
    expect(pf.designationCode).toBe('MERCHANDISER');
    const report = await get(`/imports/${job.id}/errors.csv`).expect(200);
    expect(report.text.trim().split(/\r?\n/)).toHaveLength(5);

    // re-import → UNCHANGED (no duplicates)
    const again = (await upload(csv, 'fileName=emp.csv&mode=COMMIT').expect(202)).body.data;
    expect(await waitJob(again.id)).toMatchObject({
      status: 'DONE',
      createdCount: 0,
      updatedCount: 0,
      unchangedCount: 3,
    });
    expect(await h.owner.user.count({ where: { tenantId: A.tenantId, employeeCode: 'IMP-1' } })).toBe(1);

    // a row refused while applying (unplaceable: inactive node) is FAILED alone, the others go on
    await h.owner.hierarchyNode.update({ where: { id: terr().state }, data: { status: 'INACTIVE' } });
    const csv2 =
      'employee_code,name,mobile,roles,territory_code\n' +
      'IMP-8,Ok Person,9822100008,FIELD_EMPLOYEE,\n' +
      'IMP-9,Refused,9822100009,FIELD_EMPLOYEE,MH\n';
    const j2 = (await upload(csv2, 'fileName=emp2.csv&mode=COMMIT').expect(202)).body.data;
    const d2 = await waitJob(j2.id);
    await h.owner.hierarchyNode.update({ where: { id: terr().state }, data: { status: 'ACTIVE' } });
    // MH inactive → unknown at validation (only ACTIVE nodes are offered)
    expect(d2).toMatchObject({ status: 'DONE', createdCount: 1 });
    expect(await h.owner.user.count({ where: { tenantId: A.tenantId, employeeCode: 'IMP-9' } })).toBe(0);
  });

  // Phase 11 review of B0 (#5): a joining date stored before the year range existed is sent back unchanged
  it('employee import keeps an unchanged stored joining date outside the year range; a changed one is a row error', async () => {
    const field = await h.owner.user.findUniqueOrThrow({ where: { id: A.userId } });
    const before = await h.owner.employeeProfile.findFirstOrThrow({ where: { userId: A.userId } });
    await h.owner.employeeProfile.update({ where: { id: before.id }, data: { joiningDate: dayToDate('0027-01-26') } });
    try {
      const row = (jd: string, designation: string) =>
        'employee_code,name,mobile,roles,designation,joining_date\n' +
        `${field.employeeCode},${field.name},${field.mobile},FIELD_EMPLOYEE,${designation},${jd}\n`;
      // same stored date (both written forms), another field changed: the row is valid and the date stays
      for (const jd of ['0027-01-26', '26/01/0027']) {
        const job = (await upload(row(jd, 'SALES_EXECUTIVE'), 'fileName=jd.csv&mode=COMMIT').expect(202)).body.data;
        const done = await waitJob(job.id);
        expect(done, jd).toMatchObject({ status: 'DONE', invalidRows: 0 });
        const p = await h.owner.employeeProfile.findFirstOrThrow({ where: { userId: A.userId } });
        expect(p.joiningDate?.toISOString().slice(0, 10)).toBe('0027-01-26');
        expect(p.designationCode).toBe('SALES_EXECUTIVE');
      }
      // a different date outside the range stays a row error
      const bad = (await upload(row('0028-01-26', 'MERCHANDISER'), 'fileName=jd2.csv&mode=PREVIEW').expect(202)).body
        .data;
      expect(await waitJob(bad.id)).toMatchObject({ status: 'PREVIEW_READY', validRows: 0, invalidRows: 1 });
      const inv = (await get(`/imports/${bad.id}/rows?status=INVALID`).expect(200)).body.data;
      expect(inv[0].errors[0]).toMatchObject({ column: 'joining_date', code: 'DATE_OUT_OF_RANGE' });
      // somebody else's stored date does not make it valid for a new person
      const other = (
        await upload(
          'employee_code,name,mobile,roles,joining_date\nJD-NEW,New Person,9822100077,FIELD_EMPLOYEE,0027-01-26\n',
          'fileName=jd3.csv&mode=PREVIEW',
        ).expect(202)
      ).body.data;
      expect(await waitJob(other.id)).toMatchObject({ status: 'PREVIEW_READY', validRows: 0, invalidRows: 1 });
    } finally {
      await h.owner.employeeProfile.update({
        where: { id: before.id },
        data: { joiningDate: before.joiningDate, designationCode: before.designationCode },
      });
    }
  });

  it('authorization: field user cannot list / create employees; other organization cannot import into A', async () => {
    const field = await webLogin(h, A.code, '9876543210', DEMO_PASSWORD).catch(() => null);
    if (field) {
      await get('/employees', field).expect(403);
      await send('post', '/teams', { code: 'X', name: 'x', reason: 'x' }, field).expect(403);
    }
    const s = await login(h, A.code);
    await h.http().get(`${api}/admin/employees`).set(s.headers).expect(403);
    const jobs = (await get('/imports?kind=EMPLOYEE', adminB).expect(200)).body.data;
    expect(jobs).toEqual([]);
  });
});
