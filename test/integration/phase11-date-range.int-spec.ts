import { randomUUID } from 'node:crypto';
import { dayToDate } from '../../src/common/dates.js';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { req, setupAsset } from '../support/approvals.js';
import { grantToRole } from '../support/rbac.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Phase 11 first fixes (HANDOVER 3.2 step 5.2, GAPS "Plain date fields accept an unfinished year"): the shared date and
 * date-time types refuse a year outside the configured range (DATE_MIN_YEAR / DATE_MAX_YEAR, default 1900–2199) with a
 * normal field error — web, phone, filters; a stored value outside the range stays readable and a record holding one
 * stays editable in its other fields (the value sent back unchanged), while a changed value is checked.
 */
const api = '/api/v1';

describeDb('Phase 11 — sensible dates (year range)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let field: Session;

  const send = (method: 'post' | 'patch', path: string, body: object, s: WebSession | Session = admin) =>
    h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session = admin) => h.http().get(`${api}${path}`).set(s.headers);
  const fieldError = (body: { error: { code: string; details?: unknown } }, path: string) => {
    expect(body.error.code).toBe('VALIDATION_FAILED');
    const d = body.error.details as { path: string; message?: string }[];
    expect(
      d.find((x) => x.path === path),
      JSON.stringify(d),
    ).toMatchObject({
      message: 'Expected a year from 1900 to 2199',
    });
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'DRY');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    await setupAsset(h, admin, { rule: false });
    await grantToRole(
      h,
      A.tenantId,
      'ORG_ADMIN',
      ['view', 'create', 'update'].map((a) => `entity.asset.${a}`),
    );
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
  });
  afterAll(async () => h?.close());

  it('new values: a year such as 0027 is a field error on web, phone and filters; 20270 is not a date', async () => {
    fieldError(
      (
        await send('post', '/admin/holidays', {
          date: '0027-01-26',
          name: 'Typo day',
          typeCode: 'NATIONAL',
          reason: 'x',
        }).expect(400)
      ).body,
      'date',
    );
    const five = await send('post', '/admin/holidays', {
      date: '20270-01-26',
      name: 'Typo day',
      typeCode: 'NATIONAL',
      reason: 'x',
    }).expect(400);
    expect(five.body.error.details[0]).toMatchObject({ path: 'date' });
    fieldError(
      (
        await send(
          'post',
          '/admin/tasks',
          {
            title: 'Typo',
            categoryCode: 'SURVEY',
            dueAt: '0027-12-31T10:00:00+05:30',
            assignees: { userIds: [A.userId] },
          },
          mgr,
        ).expect(400)
      ).body,
      'dueAt',
    );
    fieldError(
      (
        await send(
          'post',
          '/mobile/leave/requests',
          { typeCode: 'CASUAL', fromDate: '0027-01-02', toDate: '0027-01-02', reason: 'x' },
          field,
        ).expect(400)
      ).body,
      'fromDate',
    );
    fieldError((await get('/admin/attendance/register?from=0027-01-01&to=0027-01-31').expect(400)).body, 'from');
    fieldError((await get('/admin/attendance/register?from=2200-01-01&to=2200-01-31').expect(400)).body, 'from');
    // the range's own edges are accepted
    await get('/admin/attendance/register?from=1900-01-01&to=1900-01-31').expect(200);
    await get('/admin/attendance/register?from=2199-12-01&to=2199-12-31').expect(200);
  });

  it('a stored holiday of year 0027 stays readable and editable in its name; a changed date is checked', async () => {
    const hol = await h.owner.holiday.create({
      data: { tenantId: A.tenantId, date: dayToDate('0027-01-26'), name: 'Old typo', typeCode: 'NATIONAL' },
    });
    const same = await send('patch', `/admin/holidays/${hol.id}`, {
      date: '0027-01-26',
      name: 'Old typo, renamed',
      version: hol.version,
      reason: 'rename',
    });
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    // read back as stored
    expect(same.body.data).toMatchObject({ date: '0027-01-26', name: 'Old typo, renamed' });
    fieldError(
      (
        await send('patch', `/admin/holidays/${hol.id}`, {
          date: '0028-01-26',
          version: hol.version + 1,
          reason: 'x',
        }).expect(400)
      ).body,
      'date',
    );
    // corrected into the range: accepted
    await send('patch', `/admin/holidays/${hol.id}`, {
      date: '2027-01-26',
      version: hol.version + 1,
      reason: 'fix',
    }).expect(200);
  });

  it('an employee whose stored joining date is 0027 stays editable; a changed out-of-range date is refused', async () => {
    await h.owner.employeeProfile.upsert({
      where: { tenantId_userId: { tenantId: A.tenantId, userId: A.userId } },
      create: { tenantId: A.tenantId, userId: A.userId, joiningDate: dayToDate('0027-03-01') },
      update: { joiningDate: dayToDate('0027-03-01') },
    });
    const emp = (await get(`/admin/employees/${A.userId}`).expect(200)).body.data;
    expect(emp.profile.joiningDate).toBe('0027-03-01');
    const ok = await send('patch', `/admin/employees/${A.userId}`, {
      name: 'Field User (renamed)',
      profile: { joiningDate: '0027-03-01' },
      version: emp.version,
      reason: 'rename',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    fieldError(
      (
        await send('patch', `/admin/employees/${A.userId}`, {
          profile: { joiningDate: '0026-03-01' },
          version: emp.version + 1,
          reason: 'x',
        }).expect(400)
      ).body,
      'profile.joiningDate',
    );
  });

  it('a task whose stored due time is in year 0027 stays editable in its title', async () => {
    const created = await send(
      'post',
      '/admin/tasks',
      {
        title: 'Old due',
        categoryCode: 'SURVEY',
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
        assignees: { userIds: [A.userId] },
      },
      mgr,
    ).expect(200);
    const task = await h.owner.task.findFirstOrThrow({
      where: { tenantId: A.tenantId, title: 'Old due', batchId: created.body.data.batchId as string },
    });
    const old = new Date('0027-05-01T04:30:00.000Z');
    await h.owner.task.update({ where: { id: task.id }, data: { dueAt: old } });
    const same = await send(
      'patch',
      `/admin/tasks/${task.id}`,
      { title: 'Old due (renamed)', dueAt: '0027-05-01T10:00:00+05:30', version: task.version },
      mgr,
    );
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    fieldError(
      (
        await send(
          'patch',
          `/admin/tasks/${task.id}`,
          { dueAt: '0027-05-02T10:00:00+05:30', version: task.version + 1 },
          mgr,
        ).expect(400)
      ).body,
      'dueAt',
    );
  });

  it('import rows: a year outside the range is its own row error (DATE_OUT_OF_RANGE)', async () => {
    const csv =
      'Date,Name,Type\n26/01/0027,Typo one,NATIONAL\n2027-13-45,Not a date,NATIONAL\n2027-08-15,Fine,NATIONAL\n';
    const job = (
      await h
        .http()
        .post(`${api}/admin/imports/holiday?fileName=h.csv&mode=PREVIEW`)
        .set(admin.headers)
        .set('Content-Type', 'text/csv')
        .send(Buffer.from(csv))
        .expect(202)
    ).body.data;
    await h.app.get(ImportRunner).idle();
    expect((await get(`/admin/imports/${job.id}`).expect(200)).body.data).toMatchObject({
      validRows: 1,
      invalidRows: 2,
    });
    const inv = (await get(`/admin/imports/${job.id}/rows?status=INVALID`).expect(200)).body.data;
    expect(inv[0].errors[0]).toMatchObject({ column: 'date', code: 'DATE_OUT_OF_RANGE' });
    expect(inv[1].errors[0]).toMatchObject({ column: 'date', code: 'INVALID_DATE' });
  });

  it('form answers: a new 0027 answer is refused; a record holding one stays editable in its other fields', async () => {
    const bad = await req(h, 'post', '/entities/asset/records', admin, {
      data: { assetTag: 'DR-1', name: 'Typo laptop', amount: 10, purchasedOn: '0027-01-26' },
    }).expect(400);
    expect(bad.body.error.details).toEqual([
      expect.objectContaining({ path: 'purchasedOn', code: 'MIN', params: { kind: 'date', limit: '1900-01-01' } }),
    ]);
    const rec = (
      await req(h, 'post', '/entities/asset/records', admin, {
        data: { assetTag: 'DR-2', name: 'Old laptop', amount: 10, purchasedOn: '2020-01-26' },
      }).expect(201)
    ).body.data;
    // an answer stored before the rule
    const row = await h.owner.entityRecord.findUniqueOrThrow({ where: { id: rec.id } });
    await h.owner.entityRecord.update({
      where: { id: rec.id },
      data: { data: { ...(row.data as object), purchasedOn: '0027-01-26' } },
    });
    const read = (await req(h, 'get', `/entities/asset/records/${rec.id}`, admin).expect(200)).body.data;
    expect(read.data.purchasedOn).toBe('0027-01-26');
    const renamed = await req(h, 'patch', `/entities/asset/records/${rec.id}`, admin, {
      data: { name: 'Old laptop, renamed' },
      version: rec.version,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.data.data).toMatchObject({ name: 'Old laptop, renamed', purchasedOn: '0027-01-26' });
    const changed = await req(h, 'patch', `/entities/asset/records/${rec.id}`, admin, {
      data: { purchasedOn: '0026-01-26' },
      version: renamed.body.data.version,
    }).expect(400);
    expect(changed.body.error.details[0]).toMatchObject({ path: 'purchasedOn', code: 'MIN' });
  });
});
