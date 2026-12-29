import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DataScope } from '../../src/generated/prisma/client.js';
import { expireExports, lockExports } from '../../src/insights/exports/export-job.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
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
const EDIT = ['portal.org.access', 'employee.record.view', 'employee.record.edit', 'role.record.view'];

/**
 * Security audit of the exports (29 December 2026), four points: the reporting line and the territory are two groups of
 * people, so neither is "more" than the other when somebody gives rights; an action with two permissions covers a person
 * only when both do; two lock orders.
 */
describeDb('Phase 11 — giving rights between reporting line and territory, two permissions, lock order', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let me: WebSession;
  let meId = '';
  let reporting: Record<string, string>;
  let territory: Record<string, string>;
  const people: Record<string, string> = {};

  const send = (m: 'post' | 'patch' | 'put', p: string, body: object, s = me) =>
    h
      .http()
      [m](`${api}/admin${p}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const bump = () => h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
  const tx = <T>(fn: (t: Tx) => Promise<T>) => h.app.get(PrismaService).withTenant(A.tenantId, fn);
  const role = async (permissionKeys: string[], dataScope: DataScope, scopeMaxDepth: number | null = null) => {
    const key = `SG_${randomUUID().slice(0, 8).toUpperCase()}`;
    const channel = { calculatedChannel: 'BOTH', confirmedChannel: 'BOTH' } as const;
    const { id } = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key,
        name: key,
        status: 'ACTIVE',
        dataScope,
        scopeMaxDepth,
        permissionKeys,
        ...channel,
      },
    });
    return id;
  };
  const holds = async (userId: string, ...roleIds: string[]) => {
    await h.owner.userRole.deleteMany({ where: { userId } });
    await h.owner.userRole.createMany({ data: roleIds.map((roleId) => ({ tenantId: A.tenantId, userId, roleId })) });
    await bump();
  };
  const versionOf = async (id: string) => (await h.owner.user.findUniqueOrThrow({ where: { id } })).version;
  const waiting = async (kind: string) => {
    for (let i = 0; i < 300; i++) {
      const [r] = await h.owner.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE a.datname = current_database() AND NOT l.granted AND l.locktype = ${kind}`;
      if (r!.n) return;
      await new Promise((ok) => setTimeout(ok, 20));
    }
    throw new Error(`nobody waits for ${kind}`);
  };

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'scope-grants-')),
    });
    A = await seedTestTenant(h, 'SGR');
    const { tenantId } = A;
    reporting = A.nodeIds.ORG_REPORTING!;
    territory = A.nodeIds.TERRITORY!;
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    meId = (await h.owner.user.findFirstOrThrow({ where: { tenantId, mobile: '9876543211' } })).id;
    const place = (userId: string, treeKey: string, nodeId: string) =>
      h.owner.nodeUserAssignment.create({
        data: { tenantId, userId, treeKey, nodeId, isPrimary: true, effectiveFrom: new Date('2026-01-01') },
      });
    await h.owner.nodeUserAssignment.deleteMany({ where: { userId: meId } });
    await place(meId, 'ORG_REPORTING', reporting.mgr!);
    await place(meId, 'TERRITORY', territory.state!);
    for (const [i, name] of ['line', 'area', 'both', 'none'].entries()) {
      const { id } = await h.owner.user.create({
        data: { tenantId, name, employeeCode: `SG-${name}`, mobile: `987655980${i}`, status: 'ACTIVE' },
      });
      people[name] = id;
      if (name === 'line' || name === 'both') await place(id, 'ORG_REPORTING', reporting.team!);
      if (name === 'area' || name === 'both') await place(id, 'TERRITORY', territory.city!);
    }
    await holds(meId, await role([...EDIT, 'customer.record.view'], 'ORG'));
    me = await webLogin(h, A.code, '9876543211', DEMO_PASSWORD);
  }, 120_000);
  afterAll(async () => h?.close());

  const LINE = ['REPORTING_SUBTREE', null] as const;
  const LINE1 = ['REPORTING_SUBTREE', 1] as const;
  const AREA = ['TERRITORY_SUBTREE', null] as const;
  const AREA1 = ['TERRITORY_SUBTREE', 1] as const;
  const OWN = ['OWN', null] as const;
  const ORG = ['ORG', null] as const;
  type G = readonly [DataScope, number | null];
  const cases: [G, G, 200 | 403][] = [
    [AREA, LINE, 403],
    [AREA, LINE1, 403],
    [LINE, AREA, 403],
    [LINE, AREA1, 403],
    [AREA, AREA, 200],
    [AREA, AREA1, 200],
    [AREA1, AREA, 403],
    [LINE, LINE1, 200],
    [LINE1, LINE, 403],
    [AREA, OWN, 200],
    [AREA, ORG, 403],
    [ORG, LINE, 200],
    [ORG, AREA, 200],
  ];
  const label = ([s, d]: G) => `${s}${d ?? ''}`;
  it.each(cases.map(([a, b, s]) => [label(a), label(b), s, a, b] as const))(
    'somebody with %s gives a role with %s → %i',
    async (_a, _b, status, mine, given) => {
      // the person is in the scope of the action either way; what counts is the scope for customer.record.view
      await holds(meId, await role(EDIT, 'ORG'), await role(['customer.record.view'], ...mine));
      await holds(people.both!);
      const give = await role(['customer.record.view'], ...given);
      const version = await versionOf(people.both!);
      const r = await send('put', `/users/${people.both}/roles`, { roleIds: [give], version, reason: 'x' });
      expect(r.status, JSON.stringify(r.body)).toBe(status);
      if (status === 403) {
        expect(r.body.error.details).toMatchObject({
          reason: 'SCOPE_ESCALATION',
          scopedPermission: 'customer.record.view',
          dataScope: given[0],
          ownDataScope: mine[0],
        });
        if (mine[0] === 'TERRITORY_SUBTREE' && given[0] === 'REPORTING_SUBTREE')
          expect(r.body.error.message).toMatch(/reporting line.*territory.*neither contains the other/);
      }
    },
  );

  it('a grant somebody already has stays, but only a person whose scope contains it may change them', async () => {
    const line = await role(['customer.record.view'], 'REPORTING_SUBTREE');
    await holds(people.both!, line);
    await holds(meId, await role(EDIT, 'ORG'), await role(['customer.record.view'], 'TERRITORY_SUBTREE'));
    const version = await versionOf(people.both!);
    const r = await send('patch', `/users/${people.both}`, { name: 'Both two', version, reason: 'x' });
    expect(r.status).toBe(403);
    expect(await h.owner.userRole.count({ where: { userId: people.both!, roleId: line } })).toBe(1);
    await holds(meId, await role(EDIT, 'ORG'), await role(['customer.record.view'], 'REPORTING_SUBTREE'));
    await send('patch', `/users/${people.both}`, { name: 'Both two', version, reason: 'x' }).expect(200);
  });

  it('a placement opens no reporting line for a person whose placer sees by territory, and the other way round', async () => {
    const PLACE = ['portal.org.access', 'hierarchy.node.view', 'hierarchy.assignment.manage'];
    const place = (nodeId: string, userId: string) =>
      send('post', '/hierarchy/assignments', { nodeId, userId, isPrimary: false, reason: 'x' });
    const free = () =>
      h.owner.nodeUserAssignment
        .deleteMany({ where: { userId: people.both!, isPrimary: false } })
        .then(() => undefined);
    await holds(people.both!, await role(['customer.record.view'], 'REPORTING_SUBTREE'));
    const places = await role(PLACE, 'REPORTING_SUBTREE');

    await holds(meId, places, await role(['customer.record.view'], 'TERRITORY_SUBTREE'));
    const refused = await place(reporting.mgr!, people.both!);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error.details).toMatchObject({
      reason: 'SCOPE_ESCALATION',
      scopedPermission: 'customer.record.view',
      ownDataScope: 'TERRITORY_SUBTREE',
    });
    await holds(meId, places, await role(['customer.record.view'], 'REPORTING_SUBTREE'));
    expect((await place(reporting.mgr!, people.both!)).status).toBe(200);
    await free();
    await holds(meId, places, await role(['customer.record.view'], 'ORG'));
    expect((await place(reporting.mgr!, people.both!)).status).toBe(200);
    await free();

    // the territory tree feeds only territory scopes
    await holds(people.both!, await role(['customer.record.view'], 'TERRITORY_SUBTREE'));
    await holds(meId, places, await role(['customer.record.view'], 'REPORTING_SUBTREE'));
    expect((await place(territory.state!, people.both!)).status).toBe(403);
    expect((await place(reporting.mgr!, people.both!)).status).toBe(200);
    await free();
  });

  it('team members: a person outside the scope of team.record.manage is not found, neither added nor removed', async () => {
    const team = await h.owner.team.create({
      data: { tenantId: A.tenantId, code: `SG${Date.now()}`, name: 'SG' } as never,
    });
    const edit = await role([...EDIT, 'team.record.view'], 'ORG');
    await holds(meId, edit, await role(['team.record.manage'], 'TERRITORY_SUBTREE'));
    const members = (body: object) => send('post', `/teams/${team.id}/members`, { reason: 'x', ...body });
    expect((await members({ add: [{ userId: people.line }] })).status).toBe(404);
    expect((await members({ remove: [people.line] })).status).toBe(404);
    expect((await members({ add: [{ userId: people.area }] })).status).toBe(200);
    // and the other one of the two
    await holds(meId, await role(EDIT, 'TERRITORY_SUBTREE'), await role(['team.record.manage'], 'ORG'));
    expect((await members({ add: [{ userId: people.line }] })).status).toBe(404);
    expect(await h.owner.teamMembership.count({ where: { teamId: team.id } })).toBe(1);
  });

  it('territories: a person outside the scope of employee.record.edit is not found', async () => {
    const manage = await role(['hierarchy.assignment.manage'], 'ORG');
    const put = (userId: string) =>
      send('put', `/employees/${userId}/territories`, {
        primaryNodeId: territory.city,
        additionalNodeIds: [],
        reason: 'x',
      });
    await holds(meId, await role(EDIT, 'OWN'), manage);
    expect((await put(people.none!)).status).toBe(404);
    expect(await h.owner.nodeUserAssignment.count({ where: { userId: people.none! } })).toBe(0);
    await holds(meId, await role(EDIT, 'ORG'), manage);
    expect((await put(people.none!)).status).toBe(200);
  });

  it('expiry of old files waits for the lock of the exports before it touches a row', async () => {
    let go!: () => void;
    const held = new Promise<void>((ok) => (go = ok));
    let locked!: () => void;
    const ready = new Promise<void>((ok) => (locked = ok));
    const other = tx(async (t) => {
      await lockExports(t, A.tenantId);
      locked();
      await held;
    });
    await ready;
    let done = false;
    const expiry = tx((t) => expireExports(t, A.tenantId, new Date())).then(() => (done = true));
    try {
      await waiting('advisory');
      expect(done).toBe(false);
    } finally {
      go();
      await Promise.all([other, expiry]);
    }
    expect(done).toBe(true);
  });

  it('deactivating a role while one of its people gets other roles: they wait for each other in one order', async () => {
    const leaving = await role(['customer.record.view'], 'OWN');
    const target = await role(['customer.record.view'], 'OWN');
    await holds(people.none!, leaving);
    await holds(people.area!, leaving);
    const { version } = await h.owner.role.findUniqueOrThrow({ where: { id: leaving } });
    // the steps of PUT /admin/users/:id/roles: the person's row, then a row that points to the role
    let answer!: Promise<{ status: number; body: unknown }>;
    await h.owner.$transaction(
      async (t) => {
        await t.$queryRaw`SELECT id FROM users WHERE id = ${people.none!}::uuid FOR UPDATE`;
        answer = send(
          'post',
          `/roles/${leaving}/deactivate`,
          { reason: 'x', version, reassignToRoleId: target },
          admin,
        ).then((r) => ({ status: r.status, body: r.body as unknown }));
        await waiting('transactionid');
        await t.userRole.deleteMany({ where: { userId: people.none!, roleId: leaving } });
        await t.userRole.create({ data: { tenantId: A.tenantId, userId: people.none!, roleId: leaving } });
      },
      { timeout: 30_000 },
    );
    const r = await answer;
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const now = await h.owner.userRole.findMany({ where: { userId: { in: [people.none!, people.area!] } } });
    expect(now.map((x) => x.roleId)).toEqual([target, target]);
  });
});
