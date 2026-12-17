import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { readXlsx } from '../../src/imports/xlsx.js';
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
import { grantToRole } from '../support/rbac.js';

const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Phase 7 requirements-audit close-out (TRACEABILITY (j), PHASE7_CONTRACT §11.9): dated role grants (P7-B1),
 * organization module settings (P7-B2), narrow-scope export (P7-B7), default visit frequency by class (P7-S1),
 * customer deactivation effects (P7-S2), Customer 360 notes (P7-S5), code pattern settings (P7-S7).
 */
describeDb('Phase 7 audit close-out (§11.9)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let manager: WebSession;
  let field: Session;
  let today: string;

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const send = (m: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}/admin${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const waitJob = async (id: string) => {
    await h.app.get(ImportRunner).idle();
    return (await get(`/imports/${id}`).expect(200)).body.data as Record<string, unknown>;
  };
  const upload = (kind: string, csv: string, q: string) =>
    h
      .http()
      .post(`${api}/admin/imports/${kind}?${q}`)
      .set(admin.headers)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from(csv));
  const roleId = async (key: string) =>
    (await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key, deletedAt: null } })).id;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P7Z');
    B = await seedTestTenant(h, 'P7Y');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    today = (await h.owner.visit.findFirstOrThrow({ where: { tenantId: A.tenantId } })).plannedDate
      .toISOString()
      .slice(0, 10);
  });
  afterAll(async () => h.close());

  // ───────────────────────────── P7-B1 ─────────────────────────────

  it('P7-B1 dated role grants: create / role edit / import / exit write role_assignment_history; as-of answers by day', async () => {
    // the seeded admin holds ORG_ADMIN as an open period
    const mine = (await get(`/employees/${A.adminId}/role-history`).expect(200)).body.data;
    expect(mine).toEqual([expect.objectContaining({ key: 'ORG_ADMIN', validTo: null })]);

    const e = (
      await send('post', '/employees', {
        name: 'Role Person',
        mobile: '9822700001',
        roleKeys: ['FIELD_EMPLOYEE'],
        reason: 'Hired for Nashik',
      }).expect(200)
    ).body.data;
    let hist = (await get(`/employees/${e.id}/role-history`).expect(200)).body.data;
    expect(hist).toEqual([
      expect.objectContaining({
        key: 'FIELD_EMPLOYEE',
        source: 'USER_CREATE',
        reason: 'Hired for Nashik',
        actor: { id: A.adminId, name: expect.any(String) },
        validTo: null,
        endedSource: null,
      }),
    ]);

    // role edit: FIELD_EMPLOYEE → MANAGER closes one period and opens another
    const u = await h.owner.user.findUniqueOrThrow({ where: { id: e.id } });
    await send('put', `/users/${e.id}/roles`, {
      roleIds: [await roleId('MANAGER')],
      reason: 'Promoted',
      version: u.version,
    }).expect(200);
    hist = (await get(`/employees/${e.id}/role-history`).expect(200)).body.data;
    expect(
      hist.map((r: { key: string; source: string; endedSource: string | null }) => [r.key, r.source, r.endedSource]),
    ).toEqual([
      ['MANAGER', 'USER_ROLES', null],
      ['FIELD_EMPLOYEE', 'USER_CREATE', 'USER_ROLES'],
    ]);
    expect(hist[1]).toMatchObject({ endedReason: 'Promoted', endedBy: { id: A.adminId } });
    expect(hist[1].validTo).not.toBeNull();

    // as-of today lists both (one was taken away today); a past day from a dated period answers that day's roles
    const asToday = (await get(`/employees/${e.id}/as-of?date=${today}`).expect(200)).body.data;
    expect(asToday.roles.map((r: { key: string }) => r.key).sort()).toEqual(['FIELD_EMPLOYEE', 'MANAGER']);
    await h.owner.roleAssignmentHistory.create({
      data: {
        tenantId: A.tenantId,
        userId: e.id,
        roleId: (
          await h.owner.role.create({
            data: { tenantId: A.tenantId, key: 'AUDITOR_OLD', name: 'Auditor (old)', status: 'ACTIVE' },
          })
        ).id,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
        validTo: new Date('2026-03-01T00:00:00.000Z'),
        source: 'USER_ROLES',
        reason: 'Earlier stint',
      },
    });
    expect((await get(`/employees/${e.id}/as-of?date=2026-02-10`).expect(200)).body.data.roles).toEqual([
      expect.objectContaining({ key: 'AUDITOR_OLD', validTo: '2026-03-01T00:00:00.000Z' }),
    ]);
    expect((await get(`/employees/${e.id}/as-of?date=2026-04-10`).expect(200)).body.data.roles).toEqual([]);

    // exit ends every open grant at the end of the last working day; the next day has no roles
    await send('post', `/employees/${e.id}/exit`, { kind: 'EXIT', reason: 'Resigned' }).expect(200);
    hist = (await get(`/employees/${e.id}/role-history`).expect(200)).body.data;
    expect(hist.find((r: { key: string }) => r.key === 'MANAGER')).toMatchObject({
      endedSource: 'EXIT',
      endedReason: 'Resigned',
    });
    expect(hist.every((r: { validTo: string | null }) => r.validTo !== null)).toBe(true);
    expect((await get(`/employees/${e.id}/as-of?date=${shift(today, 1)}`).expect(200)).body.data.roles).toEqual([]);
    expect(
      (await get(`/employees/${e.id}/as-of?date=${today}`).expect(200)).body.data.roles.map(
        (r: { key: string }) => r.key,
      ),
    ).toContain('MANAGER');

    // import: a new person's grants carry source IMPORT
    const job = (
      await upload(
        'employee',
        'employee_code,name,mobile,roles\nRH-IMP-1,Imported Person,9822700002,FIELD_EMPLOYEE\n',
        'fileName=rh.csv&mode=COMMIT',
      ).expect(202)
    ).body.data;
    expect(await waitJob(job.id)).toMatchObject({ status: 'DONE', createdCount: 1 });
    const imp = await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, employeeCode: 'RH-IMP-1' } });
    expect((await get(`/employees/${imp.id}/role-history`).expect(200)).body.data).toEqual([
      expect.objectContaining({ key: 'FIELD_EMPLOYEE', source: 'IMPORT', validTo: null }),
    ]);

    // other organization: 404
    await get(`/employees/${e.id}/role-history`, adminB).expect(404);
  });

  it('P7-B1 the history is append-only and tenant-isolated in the database (FORCE RLS)', async () => {
    const appDb = new pg.Client({ connectionString: h.appUrl });
    await appDb.connect();
    try {
      await appDb.query('BEGIN');
      await appDb.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [B.tenantId]);
      const seen = await appDb.query('SELECT tenant_id FROM role_assignment_history');
      expect(seen.rows.every((r: { tenant_id: string }) => r.tenant_id === B.tenantId)).toBe(true);
      expect(seen.rowCount).toBeGreaterThan(0);
      await expect(appDb.query('DELETE FROM role_assignment_history')).rejects.toThrow(/permission denied/);
      await appDb.query('ROLLBACK');
      await appDb.query('BEGIN');
      await appDb.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [B.tenantId]);
      await expect(appDb.query(`UPDATE role_assignment_history SET reason = 'x'`)).rejects.toThrow(/permission denied/);
      await appDb.query('ROLLBACK');
    } finally {
      await appDb.end();
    }
    // closed periods never change (owner included)
    const closed = await h.owner.roleAssignmentHistory.findFirstOrThrow({
      where: { tenantId: A.tenantId, NOT: { validTo: null } },
    });
    await expect(
      h.owner.roleAssignmentHistory.update({ where: { id: closed.id }, data: { validTo: new Date() } }),
    ).rejects.toThrow(/immutable/);
  });

  // ───────────────────────────── P7-B2 ─────────────────────────────

  it('P7-B2 module settings: list, switch off (data kept, 403 MODULE_NOT_ENABLED), on again, settings, outside the plan', async () => {
    const list = (await get('/modules').expect(200)).body.data;
    expect(list.subscriptionActive).toBe(true);
    const cust = list.modules.find((m: { key: string }) => m.key === 'customers');
    expect(cust).toMatchObject({ inSubscription: true, orgEnabled: true, enabled: true, version: 0 });
    expect(cust.settings.sections).toEqual(['customer']);
    expect(cust.settings.fields.map((f: { path: string }) => f.path)).toContain('customer.duplicateRadiusM');
    // a module taken out of the subscription (override) cannot be switched on by the organization
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'targets', enabled: false, reason: 'P7-B2 test' },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const outside = (await get('/modules').expect(200)).body.data.modules.find(
      (m: { key: string }) => m.key === 'targets',
    );
    expect(outside).toMatchObject({ inSubscription: false, enabled: false });
    const no = await send('patch', `/modules/${outside.key}`, { enabled: true, version: 0, reason: 'x' }).expect(403);
    expect(no.body.error).toMatchObject({ code: 'MODULE_NOT_ENABLED', details: { reason: 'NOT_IN_SUBSCRIPTION' } });
    await send('patch', '/modules/no_such_module', { enabled: false, version: 0, reason: 'x' }).expect(404);
    await send('patch', '/modules/customers', { version: 0, reason: 'x' }).expect(400);
    // the manager may not switch modules
    await send('patch', '/modules/customers', { enabled: false, version: 0, reason: 'x' }, manager).expect(403);

    const count = await h.owner.customer.count({ where: { tenantId: A.tenantId } });
    const cfg = (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).configVersion;
    const off = (
      await send('patch', '/modules/customers', { enabled: false, version: 0, reason: 'Pilot paused' }).expect(200)
    ).body.data;
    expect(off).toMatchObject({
      key: 'customers',
      inSubscription: true,
      orgEnabled: false,
      enabled: false,
      version: 1,
    });
    expect(off.reason).toBe('Pilot paused');
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).configVersion).toBe(cfg + 1);
    const denied = await get('/customers').expect(403);
    expect(denied.body.error.code).toBe('MODULE_NOT_ENABLED');
    const boot = (await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(200)).body.data;
    expect(boot.modules).not.toContain('customers');
    expect(boot.permissions).not.toContain('customer.field.create');
    // data kept
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId } })).toBe(count);
    // role editor still offers the module's permissions (a switch never changes what a role may hold)
    const perms = (await get('/permissions').expect(200)).body.data;
    const p = perms.groups
      .flatMap((g: { permissions: { key: string; selectable: boolean }[] }) => g.permissions)
      .find((x: { key: string }) => x.key === 'customer.record.view');
    expect(p.selectable).toBe(true);
    expect(
      await h.owner.auditLog.count({
        where: { tenantId: A.tenantId, action: 'org.module_disabled', reason: 'Pilot paused' },
      }),
    ).toBe(1);
    // stale version
    const stale = await send('patch', '/modules/customers', { enabled: true, version: 0, reason: 'x' }).expect(409);
    expect(stale.body.error.details).toMatchObject({ reason: 'VERSION_CONFLICT', currentVersion: 1 });
    const on = (
      await send('patch', '/modules/customers', { enabled: true, version: 1, reason: 'Pilot back' }).expect(200)
    ).body.data;
    expect(on).toMatchObject({ enabled: true, version: 2 });
    expect((await get('/customers?pageSize=100').expect(200)).body.pagination.total).toBe(count);

    // module-specific settings = the organization policy of the module's sections
    const visits = (await get('/modules').expect(200)).body.data;
    const bad = await send('patch', '/modules/customers', {
      settings: { visit: { radiusM: 150 } },
      policyVersion: visits.policyVersion,
      version: 2,
      reason: 'x',
    }).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'settings.visit', code: 'NOT_A_MODULE_SETTING' });
    const set = (
      await send('patch', '/modules/customers', {
        settings: { customer: { duplicateRadiusM: 150 } },
        policyVersion: visits.policyVersion,
        version: 2,
        reason: 'Dense market',
      }).expect(200)
    ).body.data;
    expect(set.settings.values.customer.duplicateRadiusM).toBe(150);
    expect(set.version).toBe(2);
    const pol = (await get('/policies').expect(200)).body.data;
    expect(pol.policy.customer.duplicateRadiusM).toBe(150);
    // the other organization is untouched
    const bMods = (await get('/modules', adminB).expect(200)).body.data;
    expect(bMods.modules.find((m: { key: string }) => m.key === 'customers').version).toBe(0);
  });

  // ───────────────────────────── P7-B7 ─────────────────────────────

  it('P7-B7 export: a narrow-scope exporter gets only in-scope customers (CSV + XLSX), also with an ORG export scope', async () => {
    const hidden = (
      await send('post', '/customers', {
        name: 'Zebra Hidden Wholesale',
        phone: '9000022222',
        assignedUserId: A.adminId,
        territoryNodeId: null,
        reason: 'outside the manager',
      }).expect(200)
    ).body.data;
    const mine = await h.owner.customer.findMany({ where: { tenantId: A.tenantId, assignedUserId: A.userId } });
    expect(mine.length).toBeGreaterThan(0);
    const codesOf = (csv: string) =>
      csv
        .split('\r\n')
        .slice(1)
        .filter(Boolean)
        .map((l) => l.split(',')[0]);

    // 1) export through an extra ORG-scope role, view through the manager's REPORTING scope → the intersection
    const exporter = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'EXPORTER',
        name: 'Exporter',
        permissionKeys: ['portal.org.access', 'customer.record.export'],
        status: 'ACTIVE',
        dataScope: 'ORG',
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.managerId, roleId: exporter.id } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    const csv1 = (await get('/customers/export?format=csv', manager).expect(200)).text;
    expect(csv1).not.toContain('Zebra Hidden Wholesale');
    expect(codesOf(csv1).sort()).toEqual(mine.map((c) => c.code).sort());

    // 2) the manager role itself exports (REPORTING scope for both keys)
    await h.owner.userRole.deleteMany({ where: { userId: A.managerId, roleId: exporter.id } });
    await grantToRole(h, A.tenantId, 'MANAGER', ['customer.record.export']);
    const csv2 = (await get('/customers/export?format=csv', manager).expect(200)).text;
    expect(codesOf(csv2).sort()).toEqual(mine.map((c) => c.code).sort());
    const x = await get('/customers/export?format=xlsx', manager)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const rows = readXlsx(new Uint8Array(x.body as Buffer));
    const xcodes = rows.slice(1).map((r) => r[0]);
    expect(xcodes.sort()).toEqual(mine.map((c) => c.code).sort());
    expect(rows.flat()).not.toContain('Zebra Hidden Wholesale');
    // the Org Admin's export has the hidden customer
    expect((await get('/customers/export?format=csv').expect(200)).text).toContain(hidden.code);
  });

  // ───────────────────────────── P7-S1 ─────────────────────────────

  it('P7-S1 default visit frequency from the class (create and import); explicit value kept; master exposes it', async () => {
    // forms read it from the options endpoint every signed-in user can call (prefill)
    const values = (await h.http().get(`${api}/masters/customer_class/values`).set(admin.headers).expect(200)).body.data
      .values as { code: string; metadata: Record<string, unknown> }[];
    expect(Object.fromEntries(values.map((v) => [v.code, v.metadata.visitFrequency]))).toMatchObject({
      A: 'WEEKLY',
      B: 'FORTNIGHTLY',
      C: 'MONTHLY',
    });
    const b = (await send('post', '/customers', { name: 'Class B Store', customerClass: 'B', reason: 'x' }).expect(200))
      .body.data;
    expect(b.visitFrequency).toBe('FORTNIGHTLY');
    const own = (
      await send('post', '/customers', {
        name: 'Class A Monthly',
        customerClass: 'A',
        visitFrequency: 'MONTHLY',
        reason: 'x',
      }).expect(200)
    ).body.data;
    expect(own.visitFrequency).toBe('MONTHLY');
    const none = (await send('post', '/customers', { name: 'No Class Store', reason: 'x' }).expect(200)).body.data;
    expect(none.visitFrequency).toBeNull();
    const job = (
      await upload(
        'customer',
        'customer_code,name,class,visit_frequency\nFREQ-1,Freq One,A,\nFREQ-2,Freq Two,C,WEEKLY\n',
        'fileName=f.csv&mode=COMMIT',
      ).expect(202)
    ).body.data;
    expect(await waitJob(job.id)).toMatchObject({ status: 'DONE', createdCount: 2 });
    const f1 = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'FREQ-1' } });
    const f2 = await h.owner.customer.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'FREQ-2' } });
    expect([f1.visitFrequency, f2.visitFrequency]).toEqual(['WEEKLY', 'WEEKLY']);
  });

  // ───────────────────────────── P7-S2 ─────────────────────────────

  it('P7-S2 deactivation: open planned visits cancelled (system reason), in-progress / past kept, beat record drops it', async () => {
    const [c0, c1] = [A.customerIds[0]!, A.customerIds[1]!];
    const beat = (
      await send('post', '/beats', { name: 'Deactivation Beat', customerIds: [c0, c1], reason: 'x' }).expect(200)
    ).body.data;
    await send('post', `/beats/${beat.id}/assignments`, {
      kind: 'USER',
      targetId: A.userId,
      effectiveFrom: today,
      version: beat.version,
      reason: 'x',
    }).expect(200);
    const mobileBeat = async () =>
      (await h.http().get(`${api}/mobile/beats?date=${today}`).set(field.headers).expect(200)).body.data.find(
        (x: { id: string }) => x.id === beat.id,
      ) as { customerIds: string[] };
    expect((await mobileBeat()).customerIds).toEqual([c0, c1]);

    // c0: seeded PLANNED visit today; add a future PLANNED, an IN_PROGRESS today and a past PLANNED one
    const planned = await h.owner.visit.findFirstOrThrow({ where: { tenantId: A.tenantId, customerId: c0 } });
    const mk = (status: string, day: string) =>
      h.owner.visit.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          customerId: c0,
          userId: A.userId,
          plannedDate: new Date(`${day}T00:00:00.000Z`),
          status,
        },
      });
    const future = await mk('PLANNED', shift(today, 3));
    const running = await mk('IN_PROGRESS', today);
    const past = await mk('PLANNED', shift(today, -2));

    const pv = (await send('post', `/customers/${c0}/deactivate/preview`, {}).expect(200)).body.data;
    expect(pv).toMatchObject({ futureVisits: 3, cancellableVisits: 2, beats: 1 });
    const before = (await get(`/customers/${c0}`).expect(200)).body.data;
    const beatBefore = await h.owner.beat.findUniqueOrThrow({ where: { id: beat.id } });
    const r = (
      await send('post', `/customers/${c0}/deactivate`, { version: before.version, reason: 'Shop closed down' }).expect(
        200,
      )
    ).body.data;
    expect(r.active).toBe(false);
    expect(r.effects).toEqual({ visitsCancelled: 2, visitsKept: 0, beatsUpdated: 1 });
    const status = async (id: string) => (await h.owner.visit.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(planned.id)).toBe('CANCELLED');
    expect(await status(future.id)).toBe('CANCELLED');
    expect(await status(running.id)).toBe('IN_PROGRESS');
    expect(await status(past.id)).toBe('PLANNED');
    const audit = await h.owner.auditLog.findFirstOrThrow({
      where: { tenantId: A.tenantId, action: 'visit.cancel', entityId: planned.id },
    });
    expect(audit.reason).toBe('Customer deactivated: Shop closed down');
    // the phone's beat record leaves it out; the admin beat detail flags it; the beat moved for the delta pull
    expect((await mobileBeat()).customerIds).toEqual([c1]);
    const detail = (await get(`/beats/${beat.id}`).expect(200)).body.data;
    expect(detail.customers.map((m: { customerId: string; active: boolean }) => [m.customerId, m.active])).toEqual([
      [c0, false],
      [c1, true],
    ]);
    expect((await h.owner.beat.findUniqueOrThrow({ where: { id: beat.id } })).updatedAt.getTime()).toBeGreaterThan(
      beatBefore.updatedAt.getTime(),
    );
    // history is kept; reactivating puts it back on the beat (cancelled visits stay cancelled)
    const hist = (await get(`/customers/${c0}/history`).expect(200)).body.data;
    expect(hist[0]).toMatchObject({ action: 'DEACTIVATED', reason: 'Shop closed down' });
    const back = (
      await send('post', `/customers/${c0}/activate`, { version: r.version, reason: 'Reopened' }).expect(200)
    ).body.data;
    expect(back.effects).toEqual({ visitsCancelled: 0, visitsKept: 0, beatsUpdated: 1 });
    expect((await mobileBeat()).customerIds).toEqual([c0, c1]);
    expect(await status(future.id)).toBe('CANCELLED');
  });

  // ───────────────────────────── P7-S5 ─────────────────────────────

  it('P7-S5 notes: add (note or edit permission, in scope), list, in the 360 timeline; append-only; isolation', async () => {
    const c = A.customerIds[2]!;
    await send('post', `/customers/${c}/notes`, { text: '   ' }).expect(400);
    const n = (await send('post', `/customers/${c}/notes`, { text: 'Owner prefers morning visits' }).expect(200)).body
      .data;
    expect(n).toMatchObject({ customerId: c, text: 'Owner prefers morning visits', author: { id: A.adminId } });
    const list = (await get(`/customers/${c}/notes`).expect(200)).body.data;
    expect(list.map((x: { id: string }) => x.id)).toEqual([n.id]);
    const v360 = (await get(`/customers/${c}/360`).expect(200)).body.data;
    expect(v360.notes[0]).toMatchObject({ id: n.id });
    expect(v360.timeline.find((t: { kind: string }) => t.kind === 'NOTE')).toMatchObject({
      id: `n:${n.id}`,
      detail: 'Owner prefers morning visits',
    });
    expect(
      await h.owner.auditLog.count({ where: { tenantId: A.tenantId, action: 'customer.note_added', entityId: c } }),
    ).toBe(1);
    // the manager can read (view scope) but holds neither customer.note.create nor customer.record.edit
    await get(`/customers/${c}/notes`, manager).expect(200);
    await send('post', `/customers/${c}/notes`, { text: 'x' }, manager).expect(403);
    await grantToRole(h, A.tenantId, 'MANAGER', ['customer.note.create']);
    await send('post', `/customers/${c}/notes`, { text: 'Manager note' }, manager).expect(200);
    // a customer outside the manager's scope is not found
    const out = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        name: 'Outside Note Co',
        status: 'ACTIVE',
        assignedUserId: A.adminId,
      },
    });
    await send('post', `/customers/${out.id}/notes`, { text: 'x' }, manager).expect(404);
    // other organization
    await get(`/customers/${c}/notes`, adminB).expect(404);
    await send('post', `/customers/${c}/notes`, { text: 'x' }, adminB).expect(404);
    // append-only for the API role
    const appDb = new pg.Client({ connectionString: h.appUrl });
    await appDb.connect();
    try {
      await appDb.query('BEGIN');
      await appDb.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [A.tenantId]);
      await expect(appDb.query(`UPDATE customer_notes SET text = 'x'`)).rejects.toThrow(/permission denied/);
      await appDb.query('ROLLBACK');
    } finally {
      await appDb.end();
    }
  });

  // ───────────────────────────── P7-S7 ─────────────────────────────

  it('P7-S7 org settings: customerCode and beatCode patterns are editable; next codes preview them', async () => {
    const s = (await get('/org-settings').expect(200)).body.data;
    const bad = await send('patch', '/org-settings', {
      version: s.version,
      customerCode: { pattern: '{NOPE}' },
      reason: 'x',
    }).expect(400);
    expect(bad.body.error.details[0].path).toContain('customerCode');
    const next = (
      await send('patch', '/org-settings', {
        version: s.version,
        customerCode: { pattern: '{PREFIX}/{SEQ:5}', prefix: 'CU' },
        beatCode: { pattern: '{PREFIX}-{SEQ:3}', prefix: 'RT', enabled: true },
        reason: 'New numbering',
      }).expect(200)
    ).body.data;
    expect(next.customerCode).toMatchObject({ pattern: '{PREFIX}/{SEQ:5}', prefix: 'CU' });
    expect(next.beatCode).toMatchObject({ pattern: '{PREFIX}-{SEQ:3}', prefix: 'RT' });
    const codes = (await get('/org-settings/next-codes').expect(200)).body.data;
    expect(codes.customerCode).toMatch(/^CU\/\d{5}$/);
    expect(codes.beatCode).toMatch(/^RT-\d{3}$/);
    expect(codes.employeeCode === null || typeof codes.employeeCode === 'string').toBe(true);
    const c = (await send('post', '/customers', { name: 'Pattern Customer', reason: 'x' }).expect(200)).body.data;
    expect(c.code).toBe(codes.customerCode);
    await get('/org-settings/next-codes', adminB).expect(200);
  });
});
