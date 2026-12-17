import { addDays, dateToDay, todayIn } from '../../src/common/dates.js';
import { seedUuid } from '../../prisma/seed-catalogue.js';
import { upgradeDemoBeatTeamAssignment } from '../../prisma/seed-demo-upgrades.js';
import { seedTenant } from '../../prisma/seed-demo.js';
import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  syncOp,
  WEB,
  webLogin,
} from '../support/harness.js';

/** Phase 7 follow-ups (2026-12-17): unplanned visit stop number, DEMO NSK-B3 team assignment, re-seed bumps, org lookup throttle. */
const api = '/api/v1';

describeDb('Phase 7 follow-ups: visit sequence, DEMO seed upgrades', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;
  beforeAll(async () => {
    h = await createHarness();
    T = await seedTestTenant(h, 'P7F', { hierarchy: 'demo' });
  });
  afterAll(async () => h.close());

  it('a visit created through sync without a sequence has no stop number (null), not stop 0', async () => {
    const s = await login(h, T.code);
    const push = (ops: unknown[]) =>
      h.http().post(`${api}/mobile/sync/push`).set(s.headers).send({ operations: ops }).expect(200);
    const unplanned = syncOp({
      entity: 'visit',
      op: 'CREATE',
      payload: { customerId: T.customerIds[0], plannedDate: T.today, status: 'UNPLANNED' },
    });
    const positioned = syncOp({
      entity: 'visit',
      op: 'CREATE',
      payload: { customerId: T.customerIds[1], plannedDate: T.today, sequence: 4 },
    });
    const [r1, r2] = (await push([unplanned, positioned])).body.data.results;
    expect(r1).toMatchObject({ status: 'ACCEPTED', serverRecord: { sequence: null, status: 'UNPLANNED' } });
    expect(r2).toMatchObject({ status: 'ACCEPTED', serverRecord: { sequence: 4 } });
    expect((await h.owner.visit.findUnique({ where: { id: unplanned.entityId } }))!.sequence).toBeNull();
    // pulled back as null too
    const changes: { id: string; record?: { sequence: number | null } }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const q = cursor === undefined ? { dataset: 'visits' } : { dataset: 'visits', cursor };
      const d = (await h.http().get(`${api}/mobile/sync/pull`).query(q).set(s.headers).expect(200)).body.data;
      changes.push(...d.changes);
      cursor = d.nextCursor;
      if (!d.hasMore) break;
    }
    expect(changes.find((c) => c.id === unplanned.entityId)?.record?.sequence).toBeNull();
    expect(changes.find((c) => c.id === positioned.entityId)?.record?.sequence).toBe(4);
  });

  it('fresh DEMO seed: NSK-B3 is a TEAM assignment to NSK-FIELD-1', async () => {
    const beatId = seedUuid(`${T.code}:beat:NSK-B3`);
    const team = await h.owner.team.findFirstOrThrow({ where: { tenantId: T.tenantId, code: 'NSK-FIELD-1' } });
    const rows = await h.owner.beatAssignment.findMany({ where: { beatId } });
    expect(rows).toEqual([expect.objectContaining({ kind: 'TEAM', teamId: team.id, userId: null, effectiveTo: null })]);
    const b1 = await h.owner.beatAssignment.findMany({ where: { beatId: seedUuid(`${T.code}:beat:NSK-B1`) } });
    expect(b1).toEqual([expect.objectContaining({ kind: 'USER', userId: T.userId })]);
  });

  it('existing DEMO database: the seed USER assignment of NSK-B3 becomes a TEAM assignment through the service, once', async () => {
    const beatId = seedUuid(`${T.code}:beat:NSK-B3`);
    const team = await h.owner.team.findFirstOrThrow({ where: { tenantId: T.tenantId, code: 'NSK-FIELD-1' } });
    // what an older seed wrote: a direct assignment to the field user
    await h.owner.beatAssignment.deleteMany({ where: { beatId } });
    const old = await h.owner.beatAssignment.create({
      data: {
        tenantId: T.tenantId,
        beatId,
        kind: 'USER',
        userId: T.userId,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        reason: 'Seed',
      },
    });
    const v0 = (await h.owner.beat.findUniqueOrThrow({ where: { id: beatId } })).version;
    const input = {
      tenantId: T.tenantId,
      tenantCode: T.code,
      adminId: T.adminId,
      fieldUserId: T.userId,
      beatId,
      teamCode: 'NSK-FIELD-1',
    };
    expect(await upgradeDemoBeatTeamAssignment(h.owner, input)).toBe('UPGRADED');
    const today = todayIn('Asia/Kolkata');
    const rows = await h.owner.beatAssignment.findMany({ where: { beatId }, orderBy: { createdAt: 'asc' } });
    expect(rows).toHaveLength(2);
    const ended = rows.find((r) => r.id === old.id)!;
    expect(dateToDay(ended.effectiveTo!)).toBe(addDays(today, -1));
    expect(ended.endedBy).toBe(T.adminId);
    const teamRow = rows.find((r) => r.kind === 'TEAM')!;
    expect(teamRow).toMatchObject({ teamId: team.id, effectiveTo: null, createdBy: T.adminId });
    expect(dateToDay(teamRow.effectiveFrom)).toBe(today);
    // normal service effects: version bumps (phones re-pull the beat), history, audit, outbox
    expect((await h.owner.beat.findUniqueOrThrow({ where: { id: beatId } })).version).toBe(v0 + 2);
    const hist = await h.owner.beatHistory.findMany({ where: { beatId }, orderBy: { version: 'asc' } });
    expect(hist.map((x) => x.action)).toEqual(expect.arrayContaining(['ASSIGNED', 'UNASSIGNED']));
    expect(await h.owner.auditLog.count({ where: { entityId: beatId, action: 'beat.assigned' } })).toBe(1);
    expect(await h.owner.auditLog.count({ where: { entityId: beatId, action: 'beat.unassigned' } })).toBe(1);
    expect(await h.owner.outboxEvent.count({ where: { aggregateId: beatId } })).toBeGreaterThanOrEqual(2);

    // idempotent
    expect(await upgradeDemoBeatTeamAssignment(h.owner, input)).toBe('ALREADY_DONE');
    expect(await h.owner.beatAssignment.count({ where: { beatId } })).toBe(2);

    // a person's assignment is never touched: an assignment that is not the seed's → skipped
    await h.owner.beatAssignment.deleteMany({ where: { beatId } });
    await h.owner.beatAssignment.create({
      data: {
        tenantId: T.tenantId,
        beatId,
        kind: 'USER',
        userId: T.userId,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        reason: 'Assigned by the manager',
        createdBy: T.managerId,
      },
    });
    expect(await upgradeDemoBeatTeamAssignment(h.owner, input)).toBe('SKIPPED');
    expect(await h.owner.beatAssignment.count({ where: { beatId } })).toBe(1);
  });

  it('re-seed bumps version / updated_at of existing customers whose content it changed, and is a no-op after', async () => {
    const code = 'CUS-NSK-005';
    const c0 = await h.owner.customer.findFirstOrThrow({ where: { tenantId: T.tenantId, code } });
    const other = await h.owner.customer.findFirstOrThrow({ where: { tenantId: T.tenantId, code: 'CUS-NSK-006' } });
    // (a) an older seed without contacts: the re-seed adds them → bump
    await h.owner.customerContact.deleteMany({ where: { customerId: c0.id } });
    // (b) an older seed run added contacts without bumping the row (devices kept the stale copy) → healed
    const stale = new Date(Date.now() - 3_600_000);
    await h.owner.customer.update({ where: { id: other.id }, data: { updatedAt: stale } });
    const input = {
      code: T.code,
      name: `Tenant ${T.code}`,
      mobile: '9876543210',
      employeeCode: 'EMP-1',
      employeeName: 'Field User',
      security: { maxDevicesPerUser: 20 },
      hierarchy: 'demo' as const,
    };
    const before = Date.now();
    await seedTenant(h.owner, input);
    const c1 = await h.owner.customer.findUniqueOrThrow({ where: { id: c0.id } });
    const o1 = await h.owner.customer.findUniqueOrThrow({ where: { id: other.id } });
    expect(await h.owner.customerContact.count({ where: { customerId: c0.id } })).toBeGreaterThan(0);
    expect(c1.version).toBe(c0.version + 1);
    expect(c1.updatedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(o1.version).toBe(other.version + 1);
    expect(o1.updatedAt.getTime()).toBeGreaterThan(stale.getTime());

    // nothing changed → nothing bumped
    const snapshot = await h.owner.customer.findMany({
      where: { tenantId: T.tenantId },
      select: { id: true, version: true },
      orderBy: { id: 'asc' },
    });
    const beats = await h.owner.beat.findMany({
      where: { tenantId: T.tenantId },
      select: { id: true, version: true },
      orderBy: { id: 'asc' },
    });
    await seedTenant(h.owner, input);
    expect(
      await h.owner.customer.findMany({
        where: { tenantId: T.tenantId },
        select: { id: true, version: true },
        orderBy: { id: 'asc' },
      }),
    ).toEqual(snapshot);
    expect(
      await h.owner.beat.findMany({
        where: { tenantId: T.tenantId },
        select: { id: true, version: true },
        orderBy: { id: 'asc' },
      }),
    ).toEqual(beats);
  });
});

describeDb('Phase 7 follow-ups: customer policy fields and the pin_code term', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('customer.weakAccuracyM / maxContacts have defaults in bootstrap, maxContacts limits contacts, pin_code term exists', async () => {
    const T = await seedTestTenant(h, 'P7P');
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const field = await login(h, T.code);
    const boot = (await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(200)).body.data;
    expect(boot.policy.customer).toMatchObject({ weakAccuracyM: 100, maxContacts: 5 });
    const send = (m: 'post' | 'patch', path: string, body: object) =>
      h
        .http()
        [m](`${api}/admin${path}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const contacts = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `Contact ${i + 1}` }));
    // default 5
    const six = await send('post', '/customers', { name: 'Six Contacts Store', contacts: contacts(6) }).expect(400);
    expect(six.body.error.details).toEqual(
      expect.arrayContaining([{ path: 'contacts', code: 'TOO_MANY', params: { max: 5 } }]),
    );
    await send('post', '/customers', { name: 'Five Contacts Store', contacts: contacts(5) }).expect(200);
    // the organization lowers it to 2
    const mods = (await h.http().get(`${api}/admin/modules`).set(admin.headers).expect(200)).body.data;
    expect(
      mods.modules
        .find((m: { key: string }) => m.key === 'customers')
        .settings.fields.map((f: { path: string }) => f.path),
    ).toEqual(expect.arrayContaining(['customer.weakAccuracyM', 'customer.maxContacts']));
    await send('patch', '/modules/customers', {
      settings: { customer: { maxContacts: 2, weakAccuracyM: 40 } },
      policyVersion: mods.policyVersion,
      version: 0,
      reason: 'Small shops',
    }).expect(200);
    const three = await send('post', '/customers', { name: 'Three Contacts Store', contacts: contacts(3) }).expect(400);
    expect(three.body.error.details).toEqual(
      expect.arrayContaining([{ path: 'contacts', code: 'TOO_MANY', params: { max: 2 } }]),
    );
    const boot2 = (await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(200)).body.data;
    expect(boot2.policy.customer).toMatchObject({ weakAccuracyM: 40, maxContacts: 2 });
    // above the ceiling is refused by the policy editor
    await send('patch', '/modules/customers', {
      settings: { customer: { maxContacts: 21 } },
      policyVersion: mods.policyVersion + 1,
      version: 0,
      reason: 'x',
    }).expect(400);

    const terms = (await h.http().get(`${api}/admin/terminology`).set(admin.headers).expect(200)).body.data.terms as {
      key: string;
      defaultLabels: Record<string, string>;
    }[];
    expect(terms.find((x) => x.key === 'pin_code')?.defaultLabels).toEqual({
      en: 'Postal code',
      hi: 'पिन कोड',
      mr: 'पिन कोड',
    });
  });
});

describeDb('Org-code lookup throttle: per IP + org code, its own bucket (not password sign-in)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ ORG_LOOKUP_RATE_LIMIT_MAX: '3', AUTH_RATE_LIMIT_MAX: '3' });
  });
  afterAll(async () => {
    await h.close();
    Object.assign(process.env, { ORG_LOOKUP_RATE_LIMIT_MAX: '100000', AUTH_RATE_LIMIT_MAX: '100000' });
  });

  it('limits repeated lookups of one org code without touching other codes or password sign-in', async () => {
    const T = await seedTestTenant(h, 'OLK');
    const U = await seedTestTenant(h, 'OLM');
    const discover = (orgCode: string) => h.http().post(`${api}/auth/discover`).send({ orgCode });
    const signIn = () =>
      h
        .http()
        .post(`${api}/auth/password/login`)
        .set(WEB)
        .send({ orgCode: T.code, identifier: T.adminEmail, password: DEMO_PASSWORD });
    // password sign-in attempts do not count against the lookup bucket
    expect((await signIn()).status).toBe(200);
    expect((await signIn()).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await discover(T.code)).status).toBe(200);
    const blocked = await discover(` ${T.code.toLowerCase()} `); // normalized: same org code
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    // another organization code from the same IP still works
    expect((await discover(U.code)).status).toBe(200);
    // lookups do not count against password sign-in for the same org code
    expect((await signIn()).status).toBe(200);
  });
});
