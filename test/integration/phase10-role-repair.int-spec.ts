import { readFileSync } from 'node:fs';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

/**
 * Review H6: migration 20270205500000_phase10_system_role_repair adds the permissions of the current role templates
 * to system roles no person edited, lists edited ones, never touches custom roles, and is safe to run twice.
 */
const FILE = 'prisma/migrations/20270205500000_phase10_system_role_repair/migration.sql';
/** the file as its statements: temp table, rows, DO block, drop (one session = one transaction) */
function statements(): string[] {
  const sql = readFileSync(FILE, 'utf8').replace(/^--.*$/gm, '');
  const doBlock = /DO \$\$[\s\S]*?END \$\$;/.exec(sql)![0];
  const [head, tail] = sql.split(doBlock) as [string, string];
  return [...head.split(/;\s*\n/), doBlock, ...tail.split(/;\s*\n/)].map((s) => s.trim()).filter(Boolean);
}

describeDb('Phase 10 review H6 — system role repair migration', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  const run = () =>
    h.owner.$transaction(
      async (tx) => {
        for (const st of statements()) await tx.$executeRawUnsafe(st);
      },
      // the migration walks every organization of the shared test database (slow while other suites run)
      { timeout: 150_000, maxWait: 30_000 },
    );
  const role = (key: string) =>
    h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key, deletedAt: null } });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10R');
  });
  afterAll(async () => h?.close());

  it('adds missing keys to unedited system roles only; lists edited ones; custom roles untouched; idempotent', async () => {
    const mgr = await role('MANAGER');
    const adm = await role('ORG_ADMIN');
    const full = { mgr: [...mgr.permissionKeys], adm: [...adm.permissionKeys] };
    // a stale organization: the manager role misses two keys (no person ever edited it)
    const gone = ['task.record.escalate', full.mgr.find((k) => k !== 'task.record.escalate')!];
    await h.owner.role.update({
      where: { id: mgr.id },
      data: { permissionKeys: full.mgr.filter((k) => !gone.includes(k)) },
    });
    // the Org Admin role was edited by a person (role history with an actor) and misses one key
    await h.owner.role.update({
      where: { id: adm.id },
      data: { permissionKeys: full.adm.filter((k) => k !== 'leave.balance.manage'), version: { increment: 1 } },
    });
    await h.owner.roleVersion.create({
      data: {
        tenantId: A.tenantId,
        roleId: adm.id,
        version: adm.version + 1,
        action: 'permissions_changed',
        snapshot: {},
        actorUserId: A.userId,
        reason: 'org edit',
      },
    });
    // a custom role with a short list
    const custom = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'MANAGER_LITE',
        name: 'Manager lite',
        permissionKeys: ['visit.record.view'],
        dataScope: 'REPORTING_SUBTREE',
        status: 'ACTIVE',
        calculatedChannel: 'BOTH',
        confirmedChannel: 'BOTH',
        isSystem: false,
      },
    });
    // another organization with a stale system role (its role ids may sort before or after A's)
    const B = await seedTestTenant(h, 'P10S');
    const other = await h.owner.role.findFirstOrThrow({ where: { tenantId: B.tenantId, key: 'MANAGER' } });
    await h.owner.role.update({
      where: { id: other.id },
      data: { permissionKeys: other.permissionKeys.filter((k) => k !== 'task.record.escalate') },
    });
    const authz0 = (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).authzVersion;

    await run();
    const m1 = await role('MANAGER');
    expect(m1.permissionKeys).toEqual(expect.arrayContaining(gone));
    expect(m1.version).toBe(mgr.version + 1);
    const hist = await h.owner.roleVersion.findMany({ where: { roleId: mgr.id, actorUserId: null } });
    expect(hist.at(-1)).toMatchObject({ version: m1.version, action: 'permissions_changed' });
    // each repair is audited under the role's own organization (the first version walked every organization's roles
    // in each organization's turn when row security was bypassed)
    const audit = await h.owner.auditLog.findFirstOrThrow({
      where: { tenantId: A.tenantId, entityId: mgr.id, action: 'role.permissions_repaired' },
    });
    const crossed = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM audit_logs a JOIN roles ro ON a.entity_id = ro.id::text
       WHERE a.entity = 'role' AND a.action IN ('role.permissions_repaired', 'role.repair_skipped')
         AND a.tenant_id <> ro.tenant_id`;
    expect(Number(crossed[0]!.n)).toBe(0);
    expect((audit.metadata as { addedKeys: string[] }).addedKeys.sort()).toEqual([...gone].sort());
    const a1 = await role('ORG_ADMIN');
    expect(a1.permissionKeys).not.toContain('leave.balance.manage');
    const skipped = await h.owner.auditLog.findMany({
      where: { tenantId: A.tenantId, entityId: adm.id, action: 'role.repair_skipped' },
    });
    expect(skipped).toHaveLength(1);
    expect((skipped[0]!.metadata as { missingKeys: string[] }).missingKeys).toEqual(['leave.balance.manage']);
    expect((await h.owner.role.findUniqueOrThrow({ where: { id: custom.id } })).permissionKeys).toEqual([
      'visit.record.view',
    ]);
    const authz1 = (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).authzVersion;
    expect(authz1).toBe(authz0 + 1);

    // second run: nothing changes, nothing listed twice
    await run();
    expect(await role('MANAGER')).toMatchObject({ version: m1.version, permissionKeys: m1.permissionKeys });
    expect(
      await h.owner.auditLog.count({
        where: { tenantId: A.tenantId, entityId: adm.id, action: 'role.repair_skipped' },
      }),
    ).toBe(1);
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).authzVersion).toBe(authz1);
  }, 180_000);
});
