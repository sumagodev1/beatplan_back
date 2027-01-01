import pg from 'pg';
import { vi } from 'vitest';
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
import { writeXlsx } from '../../src/imports/xlsx.js';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { OrgSetupService } from '../../src/org-setup/org-setup.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

const api = '/api/v1';

describeDb('Phase 7 — organization settings, calendars, holidays, import framework (§1, §2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let manager: WebSession;

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const send = (method: 'post' | 'patch' | 'put' | 'delete', path: string, body: object, s: WebSession = admin) =>
    h.http()[method](`${api}/admin${path}`).set(s.headers).send(body);
  const upload = (kind: string, body: Buffer | string, type: string, q: string, s: WebSession = admin) =>
    h
      .http()
      .post(`${api}/admin/imports/${kind}?${q}`)
      .set(s.headers)
      .set('Content-Type', type)
      .send(typeof body === 'string' ? Buffer.from(body) : body);
  const waitJob = async (id: string, s: WebSession = admin) => {
    await h.app.get(ImportRunner).idle();
    return (await get(`/imports/${id}`, s).expect(200)).body.data as Record<string, unknown>;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P7A');
    // this suite checks the organization defaults: undo the harness's wider planning horizon (90 days)
    await h.owner.orgSettings.update({
      where: { tenantId: A.tenantId },
      data: { planning: { daysAhead: 7, lockTime: '09:00', sameDayChange: 'APPROVAL' } },
    });
    B = await seedTestTenant(h, 'P7B');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211', DEMO_PASSWORD).catch(() => admin);
  });
  afterAll(async () => h.close());

  it('settings: defaults, versioned partial update, validation, config bump, audit', async () => {
    const s = (await get('/org-settings').expect(200)).body.data;
    expect(s).toMatchObject({ currency: 'INR', distanceUnit: 'KM', weekStart: 1, timezone: 'Asia/Kolkata' });
    expect(s.planning).toEqual({ daysAhead: 7, lockTime: '09:00', sameDayChange: 'APPROVAL' });
    const cfg = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const u = (
      await send('patch', '/org-settings', {
        distanceUnit: 'MI',
        workingDays: [5, 1, 2, 3, 4],
        planning: { daysAhead: 14 },
        version: s.version,
        reason: 'Pilot',
      }).expect(200)
    ).body.data;
    expect(u).toMatchObject({ distanceUnit: 'MI', workingDays: [1, 2, 3, 4, 5], version: s.version + 1 });
    expect(u.planning.daysAhead).toBe(14);
    expect(u.planning.lockTime).toBe('09:00');
    const after = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    expect(after.configVersion).toBeGreaterThan(cfg.configVersion);
    // stale version
    const c = await send('patch', '/org-settings', { currency: 'USD', version: s.version, reason: 'x' }).expect(409);
    expect(c.body.error.details.reason).toBe('VERSION_CONFLICT');
    // bad employee ID pattern
    const v = await send('patch', '/org-settings', {
      employeeId: { pattern: 'EMP-{YYYY}' },
      version: u.version,
      reason: 'x',
    }).expect(400);
    expect(v.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'INVALID_AUTO_NUMBER_PATTERN' })]),
    );
    const bad = await send('patch', '/org-settings', {
      languages: ['en'],
      defaultLanguage: 'hi',
      version: u.version,
      reason: 'x',
    }).expect(400);
    expect(bad.body.error.details[0].code).toBe('NOT_IN_LANGUAGES');
    const audit = await h.owner.auditLog.findFirst({ where: { tenantId: A.tenantId, action: 'org.settings_updated' } });
    expect(audit?.reason).toBe('Pilot');
  });

  it('calendars: default calendar seeded; create, default switch, weekly offs, shifts, delete rules', async () => {
    const list = (await get('/calendars').expect(200)).body.data;
    expect(list[0]).toMatchObject({ code: 'GENERAL', isDefault: true });
    expect(list[0].shifts[0]).toMatchObject({ code: 'GENERAL', startTime: '09:30', isDefault: true });
    expect(list[0].weeklyOffs).toEqual([{ weekday: 7, weeks: [], halfDay: false }]);

    const c = (
      await send('post', '/calendars', {
        code: 'FIELD',
        name: 'Field calendar',
        weeklyOffs: [{ weekday: 6, weeks: [2, 4], halfDay: false }],
        reason: 'Field staff',
      }).expect(201)
    ).body.data;
    expect(c.isDefault).toBe(false);
    await send('post', '/calendars', { code: 'field', name: 'Dup', reason: 'x' }).expect(409);
    // night shift (crosses midnight) + break check
    const night = (
      await send('post', `/calendars/${c.id}/shifts`, {
        code: 'NIGHT',
        name: 'Night',
        startTime: '22:00',
        endTime: '06:00',
        breakMinutes: 30,
        reason: 'x',
      }).expect(201)
    ).body.data;
    expect(night.isDefault).toBe(true);
    const tooLong = await send('post', `/calendars/${c.id}/shifts`, {
      code: 'X',
      name: 'X',
      startTime: '09:00',
      endTime: '10:00',
      breakMinutes: 90,
      reason: 'x',
    }).expect(400);
    expect(tooLong.body.error.details[0]).toMatchObject({ path: 'breakMinutes', code: 'TOO_LONG' });
    const del = await send('delete', `/calendars/${c.id}/shifts/${night.id}`, { version: 1, reason: 'x' }).expect(409);
    expect(del.body.error.details.reason).toBe('DEFAULT_SHIFT');

    // days: 2nd / 4th Saturday off
    const days = (await get(`/calendars/${c.id}/days?from=2027-01-04&to=2027-01-17`).expect(200)).body.data as {
      date: string;
      working: boolean;
      weeklyOff: string | null;
    }[];
    expect(days.find((d) => d.date === '2027-01-09')).toMatchObject({ working: false, weeklyOff: 'FULL' });
    expect(days.find((d) => d.date === '2027-01-16')).toMatchObject({ working: true, weeklyOff: null });

    // make FIELD the default → GENERAL loses it
    const cur = (await get(`/calendars/${c.id}`).expect(200)).body.data;
    await send('patch', `/calendars/${c.id}`, { isDefault: true, version: cur.version, reason: 'x' }).expect(200);
    const after = (await get('/calendars').expect(200)).body.data;
    expect(after.filter((x: { isDefault: boolean }) => x.isDefault).map((x: { code: string }) => x.code)).toEqual([
      'FIELD',
    ]);
    const now = (await get(`/calendars/${c.id}`).expect(200)).body.data;
    const r = await send('delete', `/calendars/${c.id}`, { version: now.version, reason: 'x' }).expect(409);
    expect(r.body.error.details.reason).toBe('DEFAULT_CALENDAR');
    // switch back so later tests see GENERAL as default
    const gen = after.find((x: { code: string }) => x.code === 'GENERAL');
    await send('patch', `/calendars/${gen.id}`, { isDefault: true, version: gen.version, reason: 'x' }).expect(200);
  });

  it('holidays: master type, scope, duplicates, days resolution and employee calendar override + bootstrap', async () => {
    const cal = (await get('/calendars').expect(200)).body.data[0];
    // the next 26 January from today on: the phone gets the holidays of one year ahead
    const year = Number(A.today.slice(0, 4)) + (A.today.slice(5) > '01-26' ? 1 : 0);
    await send('post', '/holidays', {
      date: `${year}-01-26`,
      name: 'Republic Day',
      typeCode: 'NOPE',
      reason: 'x',
    }).expect(400);
    const hol = (
      await send('post', '/holidays', {
        date: `${year}-01-26`,
        name: 'Republic Day',
        typeCode: 'NATIONAL',
        reason: 'x',
      }).expect(201)
    ).body.data;
    expect(hol).toMatchObject({ calendarId: null, territoryNodeId: null, optional: false });
    await send('post', '/holidays', {
      date: `${year}-01-26`,
      name: 'republic day',
      typeCode: 'NATIONAL',
      reason: 'x',
    }).expect(409);
    const nsk = (await h.owner.hierarchyNode.findFirst({
      where: { tenantId: A.tenantId, treeKey: 'TERRITORY', code: 'NSK' },
    }))!.id;
    await send('post', '/holidays', {
      date: `${year}-03-10`,
      name: 'Local fair',
      typeCode: 'REGIONAL',
      optional: true,
      territoryNodeId: nsk,
      calendarId: cal.id,
      reason: 'x',
    }).expect(201);
    const days = (await get(`/calendars/${cal.id}/days?from=${year}-01-26&to=${year}-01-26`).expect(200)).body.data;
    expect(days[0]).toMatchObject({ working: false });
    expect(days[0].holidays[0].name).toBe('Republic Day');
    const listed = (await get(`/holidays?from=${year}-01-01&to=${year}-12-31`).expect(200)).body.data;
    expect(listed.map((x: { name: string }) => x.name)).toEqual(['Republic Day', 'Local fair']);
    // other organization never sees it
    expect((await get(`/holidays?from=${year}-01-01&to=${year}-12-31`, adminB).expect(200)).body.data).toEqual([]);
    await get(`/calendars/${cal.id}`, adminB).expect(404);

    // employee calendar: override from today, past refused
    // the organization's day (the UTC date is a day behind from 00:00 to 05:30 IST: "today" would be in the past)
    const today = A.today;
    await send('put', `/employees/${A.userId}/calendar`, {
      calendarId: cal.id,
      effectiveFrom: '2020-01-01',
      reason: 'x',
    }).expect(400);
    const ec = (
      await send('put', `/employees/${A.userId}/calendar`, {
        calendarId: cal.id,
        effectiveFrom: today,
        reason: 'x',
      }).expect(200)
    ).body.data;
    expect(ec.current).toMatchObject({ calendarId: cal.id, source: 'OVERRIDE' });
    await send(
      'put',
      `/employees/${A.userId}/calendar`,
      { calendarId: cal.id, effectiveFrom: today, reason: 'x' },
      adminB,
    ).expect(404);

    // mobile bootstrap carries orgSettings + calendar with holidays
    const s = await login(h, A.code);
    const b = (await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data;
    expect(b.orgSettings).toMatchObject({ currency: 'INR', weekStart: 1 });
    expect(b.calendar.code).toBe('GENERAL');
    expect(b.calendar.shifts.length).toBeGreaterThan(0);
    expect(b.calendar.holidays.map((x: { name: string }) => x.name)).toContain('Republic Day');
  });

  it('holiday import: template, mismatch, CSV preview → commit, error report, idempotent re-import, XLSX', async () => {
    const tpl = (await get('/imports/templates/holiday').expect(200)).body.data;
    expect(tpl).toMatchObject({ kind: 'HOLIDAY', version: 1, permission: 'org.calendar.manage' });
    const file = await get('/imports/templates/holiday/file?format=xlsx').expect(200);
    expect(file.headers['content-type']).toContain('spreadsheetml');

    const mismatch = await upload('holiday', 'date,title\n2027-01-01,x\n', 'text/csv', 'fileName=h.csv').expect(400);
    expect(mismatch.body.error.details[0]).toMatchObject({ code: 'IMPORT_TEMPLATE_MISMATCH' });
    expect(mismatch.body.error.details[0].params.unknownColumns).toEqual(['title']);

    const csv =
      'Date,Name,Type,Optional,territory_code\n' +
      '2028-08-15,Independence Day,NATIONAL,no,\n' +
      '15/08/2028,Independence Day,NATIONAL,no,\n' + // duplicate in file
      '2028-02-30,Bad date,NATIONAL,,\n' +
      '2028-10-02,Gandhi Jayanti,NATIONAL,maybe,\n' +
      '2028-11-01,Diwali,FESTIVAL,yes,ZZZ\n' +
      '2028-11-02,Diwali day 2,FESTIVAL,yes,\n';
    const job = (await upload('holiday', csv, 'text/csv', 'fileName=hol.csv&mode=PREVIEW').expect(202)).body.data;
    expect(job).toMatchObject({ status: 'QUEUED', format: 'CSV', totalRows: 6 });
    const pv = await waitJob(job.id);
    expect(pv).toMatchObject({ status: 'PREVIEW_READY', validRows: 2, invalidRows: 4 });
    const inv = (await get(`/imports/${job.id}/rows?status=INVALID`).expect(200)).body.data;
    expect(inv.map((r: { rowNo: number }) => r.rowNo)).toEqual([3, 4, 5, 6]);
    expect(inv[0].errors[0].code).toBe('DUPLICATE_IN_FILE');
    expect(inv[1].errors[0]).toMatchObject({ column: 'date', code: 'INVALID_DATE' });
    expect(await h.owner.holiday.count({ where: { tenantId: A.tenantId, name: 'Independence Day' } })).toBe(0);

    await h.http().post(`${api}/admin/imports/${job.id}/commit`).set(admin.headers).send({}).expect(202);
    const done = await waitJob(job.id);
    expect(done).toMatchObject({ status: 'DONE', createdCount: 2, invalidRows: 4 });
    const report = await get(`/imports/${job.id}/errors.csv`).expect(200);
    const lines = report.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe(
      'row,key,column,code,message,date,name,type,optional,calendar_code,territory_code,name_hi,name_mr',
    );
    expect(lines.length).toBe(5);
    expect(lines.some((l) => l.startsWith('6,') && l.includes('territory_code,NOT_FOUND'))).toBe(true);

    // re-import the same file (COMMIT, partial) → UNCHANGED, never duplicated
    const again = (await upload('holiday', csv, 'text/csv', 'fileName=hol.csv&mode=COMMIT').expect(202)).body.data;
    const d2 = await waitJob(again.id);
    expect(d2).toMatchObject({ status: 'DONE', createdCount: 0, unchangedCount: 2 });
    expect(
      await h.owner.holiday.count({ where: { tenantId: A.tenantId, name: 'Independence Day', deletedAt: null } }),
    ).toBe(1);

    // all-or-nothing commit with invalid rows → FAILED INVALID_ROWS, nothing written
    const strict = (await upload('holiday', csv, 'text/csv', 'fileName=hol.csv&mode=COMMIT&partial=false').expect(202))
      .body.data;
    expect(await waitJob(strict.id)).toMatchObject({ status: 'FAILED', error: 'INVALID_ROWS' });

    // XLSX upload, update of an existing holiday (type change)
    const x = Buffer.from(
      writeXlsx(['date', 'name', 'type', 'optional'], [['2028-11-02', 'Diwali day 2', 'COMPANY', 'yes']]),
    );
    const xj = (
      await upload(
        'holiday',
        x,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'fileName=h.xlsx&mode=COMMIT',
      ).expect(202)
    ).body.data;
    expect(xj.format).toBe('XLSX');
    expect(await waitJob(xj.id)).toMatchObject({ status: 'DONE', updatedCount: 1 });

    // jobs are per organization; history lists them
    await get(`/imports/${job.id}`, adminB).expect(404);
    const hist = (await get('/imports?kind=HOLIDAY').expect(200)).body;
    expect(hist.data.length).toBe(4);
    const audit = await h.owner.auditLog.findMany({ where: { tenantId: A.tenantId, action: 'import.uploaded' } });
    expect(audit.length).toBeGreaterThanOrEqual(4);
    expect((audit[0]!.after as { fileHash: string }).fileHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('authorization: field user (mobile only) cannot reach admin setup; manager lacks calendar.manage', async () => {
    const s = await login(h, A.code);
    await h.http().get(`${api}/admin/calendars`).set(s.headers).expect(403);
    if (manager !== admin) {
      await send(
        'post',
        '/holidays',
        { date: '2029-01-01', name: 'x', typeCode: 'NATIONAL', reason: 'x' },
        manager,
      ).expect(403);
      await upload('holiday', 'date,name,type\n2029-01-01,x,NATIONAL\n', 'text/csv', 'fileName=x.csv', manager).expect(
        403,
      );
    }
  });

  it('a long all-or-nothing import keeps its lease while its one transaction is open, and stops when it is lost', async () => {
    const runner = h.app.get<unknown>(ImportRunner) as { applyChunk: (...x: unknown[]) => Promise<unknown> };
    const apply = runner.applyChunk.bind(runner);
    for (const lost of [false, true]) {
      const held = `Long import ${lost ? 'lost' : 'kept'}`;
      let go!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((r) => (go = r));
      const waiting = new Promise<void>((r) => (reached = r));
      const spy = vi.spyOn(runner, 'applyChunk').mockImplementationOnce(async (...x) => {
        reached();
        await gate;
        return apply(...x);
      });
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const file = `Date,Name,Type,Optional,territory_code\n2028-12-2${lost ? 6 : 7},${held},NATIONAL,no,\n`;
        const r = await upload('holiday', file, 'text/csv', 'fileName=l.csv&mode=COMMIT&partial=false').expect(202);
        await waiting;
        const where = { id: r.body.data.id as string };
        const short = new Date(Date.now() + 1000);
        await h.owner.importJob.update({ where, data: { leaseUntil: short, attempt: { increment: lost ? 1 : 0 } } });
        await vi.advanceTimersByTimeAsync(60_000);
        const lease = async () => (await h.owner.importJob.findUniqueOrThrow({ where })).leaseUntil!.getTime();
        if (lost) expect(await lease()).toBe(short.getTime());
        else await vi.waitFor(async () => expect(await lease()).toBeGreaterThan(Date.now() + 4 * 60_000));
        go();
        await h.app.get(ImportRunner).idle();
        expect((await h.owner.importJob.findUniqueOrThrow({ where })).status).toBe(lost ? 'IMPORTING' : 'DONE');
        expect(await h.owner.holiday.count({ where: { tenantId: A.tenantId, name: held } })).toBe(lost ? 0 : 1);
      } finally {
        vi.useRealTimers();
        spy.mockRestore();
      }
    }
  });

  it('all-or-nothing import, the server goes away while it answers the COMMIT: DONE with the right counts, once', async () => {
    const query = pg.Client.prototype.query as unknown as (...a: unknown[]) => unknown;
    const armed = new WeakSet<object>();
    let lost = 0;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...a: unknown[]) {
      const text = typeof a[0] === 'string' ? a[0] : ((a[0] as { text?: string } | null)?.text ?? '');
      if (!lost && /INSERT INTO "public"."holidays"/.test(text)) armed.add(this);
      const r = query.apply(this, a);
      if (lost || !armed.has(this) || text !== 'COMMIT') return r as never;
      lost++;
      return Promise.resolve(r).then(() => {
        throw Object.assign(new Error('terminating connection due to administrator command'), {
          code: '57P01',
          severity: 'FATAL', // as PostgreSQL sends it: the driver wraps it
        });
      }) as never;
    });
    try {
      const file = 'Date,Name,Type,Optional,territory_code\n2028-12-28,Lost answer,NATIONAL,no,\n';
      const r = await upload('holiday', file, 'text/csv', 'fileName=c.csv&mode=COMMIT&partial=false').expect(202);
      const job = () => h.owner.importJob.findUniqueOrThrow({ where: { id: r.body.data.id as string } });
      await vi.waitFor(async () => expect((await job()).status).toMatch(/DONE|FAILED/), 20_000);
      expect(lost).toBe(1);
      expect(await job()).toMatchObject({ status: 'DONE', validRows: 1, createdCount: 1, failedCount: 0 });
      expect(await h.owner.holiday.count({ where: { tenantId: A.tenantId, name: 'Lost answer' } })).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('organization profile: read, versioned partial update, validation, audit, config bump, isolation', async () => {
    const p = (await get('/org-profile').expect(200)).body.data;
    expect(p).toMatchObject({ orgCode: A.code, version: 1, taxId: null });
    expect(p.branding.primaryColor).toEqual(expect.any(String));
    const cfg = (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).configVersion;
    const u = (
      await send('patch', '/org-profile', {
        legalName: 'P7 Foods Pvt Ltd',
        taxId: '27aapfu0939f1zv',
        website: 'https://example.test',
        version: 1,
        reason: 'KYC',
      }).expect(200)
    ).body.data;
    expect(u).toMatchObject({ legalName: 'P7 Foods Pvt Ltd', taxId: '27AAPFU0939F1ZV', version: 2 });
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).configVersion).toBeGreaterThan(cfg);
    await send('patch', '/org-profile', { name: 'New name', version: 1, reason: 'x' }).expect(409);
    await send('patch', '/org-profile', { taxId: '$$', version: 2, reason: 'x' }).expect(400);
    await send('patch', '/org-profile', { branding: {}, version: 2, reason: 'x' }).expect(400);
    const audit = await h.owner.auditLog.findFirst({ where: { tenantId: A.tenantId, action: 'org.profile_updated' } });
    expect(audit?.reason).toBe('KYC');
    expect((await get('/org-profile', adminB).expect(200)).body.data.taxId).toBeNull();
  });

  it('New Year: the phone has the holidays of the new year before it begins and on its first day; a year is never repeated', async () => {
    const entered = ['2026-12-25', '2027-01-01', '2027-01-26'];
    for (const date of entered)
      await send('post', '/holidays', { date, name: `H ${date}`, typeCode: 'NATIONAL', reason: 'x' }, adminB).expect(
        201,
      );
    const phone = async (today: string) =>
      h.app
        .get(PrismaService)
        .withTenant(B.tenantId, (tx) => h.app.get(OrgSetupService).bootstrapFor(tx, B.tenantId, B.userId, today))
        .then((b) => b.calendar!.holidays.map((x) => x.date));
    expect(await phone('2026-12-31')).toEqual(entered);
    expect(await phone('2027-01-01')).toEqual(entered);
    // a holiday is a date: nothing of 2027 comes back by itself in 2028 (the list for a year is entered or imported)
    expect(await phone('2028-01-26')).toEqual(['2027-01-26']);
    const cal = (await get('/calendars', adminB).expect(200)).body.data[0] as { id: string };
    const days = (await get(`/calendars/${cal.id}/days?from=2026-12-31&to=2027-01-02`, adminB).expect(200)).body
      .data as {
      date: string;
      working: boolean;
    }[];
    expect(days.map((d) => [d.date, d.working])).toEqual([
      ['2026-12-31', true],
      ['2027-01-01', false],
      ['2027-01-02', true],
    ]);
  });
});
