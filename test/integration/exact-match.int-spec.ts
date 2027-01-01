import { randomUUID } from 'node:crypto';
import { dayToDate } from '../../src/common/dates.js';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { hashPassword } from '../../src/security/password.js';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  platformUser,
  seedTestTenant,
  WEB,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';

/** P11-B226: a typed text is never a pattern of LIKE, above all not where it finds an account. */
describeDb('a typed e-mail, code or name means exactly itself', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let hash = '';
  let phone = 9_700_000_000;

  const person = async (
    email: string | null,
    employeeCode: string,
    o: { status?: string; password?: boolean } = {},
  ) => {
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        employeeCode,
        name: `Person ${employeeCode}`,
        mobile: String(++phone),
        email,
        status: (o.status ?? 'ACTIVE') as 'ACTIVE',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId: A.roleId } });
    if (o.password !== false)
      await h.owner.userCredential.create({ data: { tenantId: A.tenantId, userId: u.id, passwordHash: hash } });
    return u;
  };
  const signIn = (identifier: string, password = DEMO_PASSWORD) =>
    h.http().post(`${api}/auth/password/login`).set(ANDROID()).send({ orgCode: A.code, identifier, password });
  /** The id of the person who is signed in, or the error */
  const who = async (identifier: string, password = DEMO_PASSWORD) => {
    const r = await signIn(identifier, password);
    if (r.status !== 200) return `${r.status} ${r.body.error.code}`;
    const token = (r.body.data as { accessToken: string }).accessToken;
    return (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sub: string }).sub;
  };
  const failures = async (id: string) => {
    const u = await h.owner.user.findUniqueOrThrow({ where: { id } });
    return { count: u.failedLoginCount, locked: u.lockedUntil !== null };
  };
  const post = (path: string, body: object) => h.http().post(`${api}/admin${path}`).set(admin.headers).send(body);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'EXM');
    admin = await webLogin(h, A.code, A.adminEmail);
    hash = await hashPassword(DEMO_PASSWORD);
  }, 120_000);
  afterAll(() => h?.close());

  describe('sign-in with a password', () => {
    it('everybody gets in with their own e-mail and code, also beside one that only `_` tells apart', async () => {
      const k = await person('ravi_k@exact.test', 'PRB_1');
      const dot = await person('ravi.k@exact.test', 'PRBX1');
      for (const x of ['ravi_k@exact.test', 'RAVI_K@Exact.test', 'PRB_1', 'prb_1', k.mobile])
        expect(await who(x), x).toBe(k.id);
      for (const x of ['ravi.k@exact.test', 'RAVI.K@exact.test', 'PRBX1', 'prbx1', dot.mobile])
        expect(await who(x), x).toBe(dot.id);
    });

    it('a pattern is the address of nobody, also with the right password', async () => {
      const lone = await person('lone@exact.test', 'LONE-7');
      const before = await h.owner.loginHistory.count({ where: { tenantId: A.tenantId, userId: lone.id } });
      for (const x of [
        'lone%@%',
        'l_ne@exact.test',
        'lone@%',
        '%lone@exact.test',
        'LONE_7',
        'LONE%',
        '\\lone@exact.test',
      ])
        expect(await who(x), x).toBe('401 INVALID_CREDENTIALS');
      expect(await h.owner.loginHistory.count({ where: { tenantId: A.tenantId, userId: lone.id } })).toBe(before);
      const last = await h.owner.loginHistory.findFirst({
        where: { tenantId: A.tenantId },
        orderBy: { createdAt: 'desc' },
      });
      expect(last).toMatchObject({ userId: null, success: false, failureReason: 'UNKNOWN_IDENTIFIER' });
    });

    it('two active people cannot share an e-mail or a code in other capitals; one who left does not stand in the way', async () => {
      const gone = await person('mina@exact.test', 'MINA-1', { status: 'EXITED' });
      const mina = await person('Mina@exact.test', 'MINA-2');
      expect(await who('MINA@exact.test')).toBe(mina.id);
      // the database itself refuses, whatever way the row comes in (idx_users_active_email, idx_users_active_employee_code)
      await expect(person('MINA@exact.test', 'MINA-3')).rejects.toMatchObject({ code: 'P2002' });
      await expect(person(null, 'mina-2')).rejects.toMatchObject({ code: 'P2002' });
      await expect(h.owner.user.update({ where: { id: gone.id }, data: { status: 'ACTIVE' } })).rejects.toMatchObject({
        code: 'P2002',
      });
      await h.owner.user.update({ where: { id: mina.id }, data: { status: 'EXITED' } });
      expect(await who('mina@exact.test')).toBe('403 ACCOUNT_INACTIVE');
    });
  });

  it('the other ways in take no pattern either: code by SMS, forgotten password, code of the organization', async () => {
    const pub = (path: string, body: object) => h.http().post(`${api}/auth${path}`).set(ANDROID()).send(body);
    const mobile = '987654321_';
    for (const [path, more] of [
      ['/otp/request', {}],
      ['/otp/verify', { otp: '123456' }],
      ['/password/forgot', {}],
      ['/password/reset', { otp: '123456', newPassword: 'Other@1234' }],
    ] as const)
      expect((await pub(path, { orgCode: A.code, mobile, ...more }).expect(400)).body.error.code).toBe(
        'VALIDATION_FAILED',
      );
    await pub('/discover', { orgCode: A.code }).expect(200);
    await pub('/discover', { orgCode: `${A.code.slice(0, -1)}_` }).expect(404);
    await pub('/discover', { email: 'x@%' }).expect(400);
  });

  describe('limits against guessing', () => {
    it('the attempts count for the account found, however its address is written; a pattern gives none more', async () => {
      const near = await person('vik.k@exact.test', 'VIKX1');
      const vik = await person('vik_k@exact.test', 'VIK_1');
      const patterns = ['vik%@%', 'vik__@exact.test', 'VIK%'];
      const wrong = 'Wrong@1234';
      const spelled = ['vik_k@exact.test', 'VIK_K@EXACT.test', 'vik_1', vik.mobile];
      for (const [i, x] of spelled.entries()) {
        expect(await who(x, wrong), x).toBe('401 INVALID_CREDENTIALS');
        for (const p of patterns) expect(await who(p, wrong), p).toBe('401 INVALID_CREDENTIALS');
        expect(await failures(vik.id)).toEqual({ count: i + 1, locked: false });
      }
      expect(await who(' Vik_K@exact.test ', wrong)).toBe('423 ACCOUNT_LOCKED'); // the fifth
      for (const x of [...spelled, 'VIK_1']) expect(await who(x), x).toBe('423 ACCOUNT_LOCKED');
      for (const p of patterns) expect(await who(p), p).toBe('401 INVALID_CREDENTIALS');
      expect(await failures(near.id)).toEqual({ count: 0, locked: false });
      expect(await who('vik.k@exact.test')).toBe(near.id);
    });

    it('a wrong password is answered the same, and after the same work, whether the account exists or not', async () => {
      await h.owner.$executeRaw`
        UPDATE tenants SET policy_settings = jsonb_set(policy_settings, '{auth,lockout}',
          '{"maxFailedAttempts": 20, "lockoutMinutes": 15}') WHERE id = ${A.tenantId}::uuid`;
      await person('real@exact.test', 'REAL-1');
      await person('left@exact.test', 'LEFT-1', { status: 'INACTIVE' });
      await person('nopass@exact.test', 'NOPASS-1', { password: false });
      const kinds = [
        'real@exact.test',
        'left@exact.test',
        'nopass@exact.test',
        'nobody@exact.test',
        'real%@%',
        'NOBODY-1',
      ];
      const ms: Record<string, number[]> = Object.fromEntries(kinds.map((k) => [k, []]));
      const answers = new Set<string>();
      for (let i = 0; i < 12; i++)
        for (const k of kinds) {
          const t = performance.now();
          const r = await signIn(k, 'Wrong@1234');
          if (i > 1) ms[k]!.push(performance.now() - t);
          answers.add(
            JSON.stringify([r.status, r.body.error.code, r.body.error.message, r.body.error.details ?? null]),
          );
        }
      expect([...answers]).toEqual([JSON.stringify([401, 'INVALID_CREDENTIALS', 'Invalid credentials', null])]);
      const median = (k: string) => ms[k]!.sort((a, b) => a - b)[5]!;
      const all = Object.fromEntries(kinds.map((k) => [k, Math.round(median(k) * 10) / 10]));
      process.stdout.write(`median ms of a refused sign-in: ${JSON.stringify(all)}\n`);
      // without the check of a password the answer would come in a small part of the time
      for (const k of kinds.slice(1)) {
        expect(all[k]! / all[kinds[0]!]!, JSON.stringify(all)).toBeGreaterThan(0.5);
        expect(all[k]! / all[kinds[0]!]!, JSON.stringify(all)).toBeLessThan(2);
      }
    });

    it('platform administrators: a pattern or part of the address finds nobody', async () => {
      const sa = await platformUser(h);
      const at = (email: string) =>
        h.http().post(`${api}/platform/auth/login`).set(WEB).send({ email, password: sa.password });
      await at(sa.email.toUpperCase()).expect(200);
      const any = `${sa.email.slice(0, 6)}_${sa.email.slice(7)}`;
      expect((await at(any).expect(401)).body.error.code).toBe('INVALID_CREDENTIALS');
      await at(sa.email.replace('@', '%@')).expect(400); // no e-mail address at all
      const resets = () => h.owner.platformPasswordReset.count({ where: { platformUserId: sa.id } });
      const before = await resets();
      await h.http().post(`${api}/platform/auth/password/forgot`).set(WEB).send({ email: any }).expect(200);
      expect(await resets()).toBe(before);
    });
  });

  describe('checks for a second one', () => {
    it('employees: an e-mail or code with `_` is free beside a similar one, and taken in other capitals', async () => {
      await person('a.b@exact.test', 'KX-1');
      const create = (email: string, employeeCode: string) =>
        post('/employees', {
          name: 'New Person',
          mobile: String(++phone),
          email,
          employeeCode,
          roleKeys: ['FIELD_EMPLOYEE'],
          reason: 'New joiner',
        });
      const made = (await create('a_b@exact.test', 'K_-1').expect(200)).body.data;
      expect(made).toMatchObject({ employeeCode: 'K_-1', email: 'a_b@exact.test' });
      expect((await create('A_B@exact.test', 'K-2').expect(409)).body.error.details).toMatchObject({ field: 'email' });
      expect((await create('c@exact.test', 'k_-1').expect(409)).body.error.details).toMatchObject({
        field: 'employeeCode',
      });
      const change = (email: string) =>
        h
          .http()
          .patch(`${api}/admin/employees/${made.id}`)
          .set(admin.headers)
          .send({ email, version: made.version, reason: 'New e-mail' });
      expect((await change('A.B@exact.test').expect(409)).body.error.details).toMatchObject({ field: 'email' });
      await person('dd@exact.test', 'DD-1');
      await change('d_@exact.test').expect(200);
    });

    it('the own e-mail on the phone: the same rule', async () => {
      await person('p.q@exact.test', 'PQ-1');
      const s = await login(h, A.code);
      const confirm = (email: string) => h.http().patch(`${api}/mobile/profile/confirm`).set(s.headers).send({ email });
      expect((await confirm('P.Q@exact.test').expect(409)).body.error.details).toMatchObject({ field: 'email' });
      await confirm('p_q@exact.test').expect(200);
    });

    it('holidays, also by import', async () => {
      const day = { date: '2028-03-03', typeCode: 'NATIONAL', reason: 'Calendar' };
      await post('/holidays', { ...day, name: 'Day A1' }).expect(201);
      await post('/holidays', { ...day, name: 'Day _1' }).expect(201);
      expect((await post('/holidays', { ...day, name: 'DAY _1' }).expect(409)).body.error.code).toBe('DUPLICATE');
      const job = (
        await h
          .http()
          .post(`${api}/admin/imports/holiday?fileName=h.csv&mode=COMMIT`)
          .set(admin.headers)
          .set('Content-Type', 'text/csv')
          .send(Buffer.from('date,name,type,optional\n2028-03-03,Day __,FESTIVAL,no\n2028-03-03,day _1,NATIONAL,no\n'))
          .expect(202)
      ).body.data;
      await h.app.get(ImportRunner).idle();
      const done = (await h.http().get(`${api}/admin/imports/${job.id}`).set(admin.headers).expect(200)).body.data;
      expect(done).toMatchObject({ status: 'DONE', createdCount: 1 });
      const names = await h.owner.holiday.findMany({
        where: { tenantId: A.tenantId, date: dayToDate('2028-03-03'), deletedAt: null },
        orderBy: { name: 'asc' },
      });
      expect(names.map((x) => `${x.name} ${x.typeCode}`).sort()).toEqual(
        ['Day A1 NATIONAL', 'Day _1 NATIONAL', 'Day __ FESTIVAL'].sort(),
      );
    });

    it('import of employees: `in` without regard to capitals is a list of texts, not of patterns', async () => {
      const p = await person(null, 'IN_1');
      await person(null, 'INX1');
      const found = async (...codes: string[]) =>
        (
          await h.owner.user.findMany({
            where: { tenantId: A.tenantId, employeeCode: { in: codes, mode: 'insensitive' } },
          })
        ).map((u) => u.id);
      expect(await found('in_1')).toEqual([p.id]);
      expect(await found('IN%', 'IN__', '%')).toEqual([]);
    });
  });

  it('searches: % and _ are signs like any other', async () => {
    const sa = await platformLogin(h);
    await post('/teams', { code: 'T-1', name: 'North 50% team', reason: 'Setup' }).expect(200);
    await post('/teams', { code: 'T-2', name: 'South team', reason: 'Setup' }).expect(200);
    const names = async (q: string) => {
      const r = await h
        .http()
        .get(`${api}/admin/teams?search=${encodeURIComponent(q)}`)
        .set(admin.headers)
        .expect(200);
      return (r.body.data as { code: string }[]).map((t) => t.code).sort();
    };
    expect(await names('50%')).toEqual(['T-1']);
    expect(await names('NORTH 50')).toEqual(['T-1']);
    expect(await names('south TEAM')).toEqual(['T-2']);
    expect(await names('S_uth')).toEqual([]);
    const claim = await h.owner.expenseClaim.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        number: 'EXM-1',
        userId: A.userId,
        periodFrom: dayToDate('2026-12-01'),
        periodTo: dayToDate('2026-12-01'),
        status: 'SUBMITTED',
        currency: 'INR',
      },
    });
    const list = async (path: string, s: Record<string, string>) => {
      const r = await h.http().get(`${api}${path}`).set(s).expect(200);
      const d = r.body.data as unknown[] | { items: unknown[] };
      return (Array.isArray(d) ? d : d.items).length;
    };
    const places: [string, string, Record<string, string>][] = [
      ['/admin/attendance/register?from=2026-12-01&to=2026-12-02&q=', 'Field', admin.headers],
      ['/admin/expense-claims?q=', claim.number, admin.headers],
      ['/platform/users?q=', sa.email, sa.headers],
      [`/platform/tenants/${A.tenantId}/users?q=`, 'Field', sa.headers],
      ['/platform/tenants?search=', A.code, sa.headers],
      ['/platform/audit-logs?action=', 'platform.auth', sa.headers],
      [`/platform/tenants/${A.tenantId}/audit?action=`, 'auth.login', sa.headers],
    ];
    for (const [path, real, s] of places) {
      expect(await list(path + encodeURIComponent(real), s), path).toBeGreaterThan(0);
      for (const sign of ['%', `${real.slice(0, 2)}_${real.slice(3)}`])
        expect(await list(path + encodeURIComponent(sign), s), `${path}${sign}`).toBe(0);
    }
  });
});
