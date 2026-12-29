import { randomUUID } from 'node:crypto';
import { DEMO, seedDemo } from '../../prisma/seed-demo.js';
import { createHarness, describeDb, type Harness, login, syncOp, webLogin } from '../support/harness.js';

const api = '/api/v1';

/**
 * PHASE10_CONTRACT N.16 DEMO seed: evidence back to BLOCK, latest build 2 (minimum 1), Asset + offline shelf-check
 * entities usable from the phone, the manager's team in today's field day; re-runnable without changes.
 */
describeDb('Phase 10 DEMO seed', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('entities, team field day, app build; a second run changes nothing', async () => {
    await seedDemo(h.owner);
    const t = await h.owner.tenant.findFirstOrThrow({ where: { code: DEMO.orgCode } });
    // evidence: platform default (BLOCK) — no visit override left
    expect((t.policyDefaults as { visit?: unknown }).visit).toBeUndefined();
    // app versions: latest 2, minimum 1, both platforms
    for (const v of await h.owner.appVersion.findMany())
      expect(v).toMatchObject({ latestBuild: 2, minimumSupportedBuild: 1 });

    // entities: published v1, permissions generated, shelf_check offline on the phone
    const ents = await h.owner.dynamicEntity.findMany({ where: { tenantId: t.id }, orderBy: { key: 'asc' } });
    expect(ents.map((e) => [e.key, e.status, e.publishedVersion])).toEqual(
      expect.arrayContaining([
        ['asset', 'ACTIVE', 1],
        ['shelf_check', 'ACTIVE', 1],
      ]),
    );
    expect(
      await h.owner.tenantPermission.count({ where: { tenantId: t.id, entityKey: { in: ['asset', 'shelf_check'] } } }),
    ).toBe(12);
    // a shelf check made offline on the phone: accepted, and it comes back in the entity_records pull
    // the DEMO device limit is 1 per person: earlier suites' test devices are revoked first
    const people = await h.owner.user.findMany({
      where: { tenantId: t.id, mobile: { in: [DEMO.mobile, DEMO.managerMobile] } },
      select: { id: true },
    });
    await h.owner.device.updateMany({
      where: { tenantId: t.id, userId: { in: people.map((p) => p.id) }, status: 'ACTIVE' },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    // simulator run 2 (role channel): the shelf check is done from the manager's phone; the Field Employee role holds
    // no BOTH-channel entity key and stays MOBILE / ACTIVE
    const mgrPhone = await login(h, DEMO.orgCode, DEMO.managerMobile);
    const ent = (await h.http().get(`${api}/entities/shelf_check`).set(mgrPhone.headers).expect(200)).body.data as {
      definition: { mobileOffline?: boolean };
    };
    expect(ent.definition.mobileOffline).toBe(true);
    const op = syncOp({
      entity: 'entity_record',
      op: 'CREATE',
      payload: { entityKey: 'shelf_check', data: { outlet: 'Shree Ganesh Kirana', facings: 6 } },
    });
    const [r] = (
      await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set({ ...mgrPhone.headers, 'Idempotency-Key': randomUUID() })
        .send({ operations: [op], deviceTime: new Date().toISOString() })
        .expect(200)
    ).body.data.results as { status: string }[];
    expect(r!.status).toBe('ACCEPTED');
    // the asset register is a web / online sample: not in the offline dataset, the manager can read it
    const mgrWeb = await webLogin(h, DEMO.orgCode, DEMO.managerMobile);
    await h.http().get(`${api}/entities/asset/records`).set(mgrWeb.headers).expect(200);

    // the manager's team: Priya + Amit placed under the manager, in Rahul's team
    const mates = await h.owner.user.findMany({
      where: { tenantId: t.id, mobile: { in: ['9876543213', '9876543214'] } },
      orderBy: { mobile: 'asc' },
    });
    const manager = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.id, mobile: DEMO.managerMobile } });
    expect(mates.map((u) => [u.name, u.reportsToUserId])).toEqual([
      ['Priya Deshmukh', manager.id],
      ['Amit Shinde', manager.id],
    ]);
    const priya = (
      await h.http().get(`${api}/mobile/team/members/${mates[0]!.id}/day`).set(mgrPhone.headers).expect(200)
    ).body.data as { visits: { statusCode: string }[] | null; attendance: { state: string } | null };
    expect(priya.visits!.length).toBe(2);
    const amit = (
      await h.http().get(`${api}/mobile/team/members/${mates[1]!.id}/day`).set(mgrPhone.headers).expect(200)
    ).body.data as { attendance: { state: string } | null; visits: unknown[] | null };
    expect(amit.attendance).toMatchObject({ state: 'NOT_CHECKED_IN' });
    expect(amit.visits!.length).toBe(1);

    // re-run: nothing added, no permission change signalled
    const count = async () => ({
      users: await h.owner.user.count({ where: { tenantId: t.id } }),
      entities: await h.owner.dynamicEntity.count({ where: { tenantId: t.id } }),
      versions: await h.owner.dynamicEntityVersion.count({ where: { tenantId: t.id } }),
      visits: await h.owner.visit.count({ where: { tenantId: t.id } }),
      days: await h.owner.attendanceDay.count({ where: { tenantId: t.id } }),
      authz: (await h.owner.tenant.findUniqueOrThrow({ where: { id: t.id } })).authzVersion,
    });
    const before = await count();
    await seedDemo(h.owner);
    expect(await count()).toEqual(before);
    // an earlier run's name (it clashed with the DEMO manager) is renamed; a name the organization changed is kept
    await h.owner.user.update({ where: { id: mates[0]!.id }, data: { name: 'Sneha Kulkarni' } });
    await seedDemo(h.owner);
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: mates[0]!.id } })).name).toBe('Priya Deshmukh');
    await h.owner.user.update({ where: { id: mates[0]!.id }, data: { name: 'Priya D. (edited)' } });
    await seedDemo(h.owner);
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: mates[0]!.id } })).name).toBe('Priya D. (edited)');
    expect(manager.name).toBe('Sneha Kulkarni');
    const fieldRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: t.id, key: 'FIELD_EMPLOYEE' } });
    expect(fieldRole.permissionKeys.filter((x) => x.startsWith('entity.'))).toEqual([]);
    expect(fieldRole).toMatchObject({ status: 'ACTIVE', calculatedChannel: 'MOBILE', confirmedChannel: 'MOBILE' });
    // a database an earlier DEMO run left with the shelf-check keys on the field role (calculated BOTH, waiting for
    // reconfirmation, edited by a person) is narrowed back to the product role on the next run; other states are kept
    const former = ['entity.shelf_check.view', 'entity.shelf_check.create', 'entity.shelf_check.update'];
    const asLeft = {
      permissionKeys: [...fieldRole.permissionKeys, ...former].sort(),
      calculatedChannel: 'BOTH' as const,
      status: 'RECONFIRMATION_REQUIRED' as const,
    };
    await h.owner.role.update({ where: { id: fieldRole.id }, data: asLeft });
    await h.owner.roleVersion.create({
      data: {
        tenantId: t.id,
        roleId: fieldRole.id,
        version: fieldRole.version,
        action: 'permissions_changed',
        snapshot: {},
        actorUserId: manager.id,
        reason: 'test: edited by a person',
      },
    });
    await seedDemo(h.owner);
    const narrowed = await h.owner.role.findUniqueOrThrow({ where: { id: fieldRole.id } });
    expect([...narrowed.permissionKeys].sort()).toEqual([...fieldRole.permissionKeys].sort());
    expect(narrowed).toMatchObject({
      status: 'ACTIVE',
      calculatedChannel: 'MOBILE',
      confirmedChannel: 'MOBILE',
    });
    // the Org Admin added another key besides: left alone
    await h.owner.role.update({
      where: { id: fieldRole.id },
      data: { ...asLeft, permissionKeys: [...asLeft.permissionKeys, 'leave.request.create'].sort() },
    });
    await seedDemo(h.owner);
    expect((await h.owner.role.findUniqueOrThrow({ where: { id: fieldRole.id } })).status).toBe(
      'RECONFIRMATION_REQUIRED',
    );
    await h.owner.role.update({
      where: { id: fieldRole.id },
      data: { permissionKeys: fieldRole.permissionKeys, calculatedChannel: 'MOBILE', status: 'ACTIVE' },
    });
    // web review H5: the DEMO Org Admin holds the demo entities' keys (the web Records screens open for them)
    const adminRole = () =>
      h.owner.role.findFirstOrThrow({ where: { tenantId: t.id, key: 'ORG_ADMIN', deletedAt: null } });
    for (const e of ['asset', 'shelf_check'])
      expect((await adminRole()).permissionKeys).toEqual(
        expect.arrayContaining(
          ['view', 'create', 'update', 'delete', 'export', 'import'].map((a) => `entity.${e}.${a}`),
        ),
      );
    // an edit by a person (role history row with an actor, a key removed) is never undone by a later run
    const ar = await adminRole();
    await h.owner.role.update({
      where: { id: ar.id },
      data: { permissionKeys: ar.permissionKeys.filter((x) => x !== 'entity.asset.delete'), version: { increment: 1 } },
    });
    await h.owner.roleVersion.create({
      data: {
        tenantId: t.id,
        roleId: ar.id,
        version: ar.version + 1,
        action: 'permissions_changed',
        snapshot: {},
        actorUserId: (await h.owner.user.findFirstOrThrow({ where: { tenantId: t.id } })).id,
        reason: 'org edit',
      },
    });
    const edited = await adminRole();
    await seedDemo(h.owner);
    expect(await adminRole()).toMatchObject({ permissionKeys: edited.permissionKeys, version: edited.version });
  });

  it('Phase 11 permissions of the admin role, although our live tests edited it: added once, later edits stay', async () => {
    const NEW = ['dashboard.template.manage', 'kpi.definition.manage', 'report.data.view', 'report.view.share'];
    await seedDemo(h.owner);
    const t = await h.owner.tenant.findFirstOrThrow({ where: { code: DEMO.orgCode } });
    const role = () => h.owner.role.findFirstOrThrow({ where: { tenantId: t.id, key: 'ORG_ADMIN', deletedAt: null } });
    const { id, permissionKeys, confirmedChannel } = await role();
    const old = [...permissionKeys.filter((k) => !NEW.includes(k)), 'att.correction.request'].sort();
    const admin = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.id, email: DEMO.adminEmail } });
    // the local database: edited by a person, so neither the migration nor the seed of the system roles touches it
    const { version } = await h.owner.role.update({
      where: { id },
      data: { permissionKeys: old, version: { increment: 1 } },
    });
    await h.owner.roleVersion.create({
      data: {
        tenantId: t.id,
        roleId: id,
        version,
        action: 'updated',
        snapshot: {},
        actorUserId: admin.id,
        reason: 'Live e2e (cleaned up)',
      },
    });

    const first = await seedDemo(h.owner);
    expect(first.upgrades.phase11AdminKeys).toBe('UPGRADED');
    const after = await role();
    expect(after).toMatchObject({ version: version + 1, status: 'ACTIVE', confirmedChannel });
    expect(after.permissionKeys).toEqual([...old, ...NEW].sort());
    const last = await h.owner.roleVersion.findFirstOrThrow({ where: { roleId: id }, orderBy: { version: 'desc' } });
    expect(last).toMatchObject({
      version: version + 1,
      action: 'permissions_changed',
      actorUserId: null,
      reason: `Sumago seed update (Phase 11): + ${NEW.join(', ')}`,
    });
    const s = await webLogin(h, DEMO.orgCode, DEMO.adminEmail);
    await h.http().get(`${api}/admin/kpi-definitions/measures`).set(s.headers).expect(200);

    // again: nothing; and a key that somebody took away afterwards does not come back
    expect((await seedDemo(h.owner)).upgrades.phase11AdminKeys).toBe('ALREADY_DONE');
    expect((await role()).version).toBe(version + 1);
    await h.owner.role.update({ where: { id }, data: { permissionKeys: old } });
    expect((await seedDemo(h.owner)).upgrades.phase11AdminKeys).toBe('ALREADY_DONE');
    expect((await role()).permissionKeys).toEqual(old);
    // the shared DEMO of the test database as it was
    await h.owner.roleVersion.deleteMany({ where: { roleId: id, version: { gte: version } } });
    await h.owner.role.update({ where: { id }, data: { permissionKeys, version: version - 1 } });
  }, 120_000);
});
