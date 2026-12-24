import { readFileSync } from 'node:fs';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

/**
 * Simulator report C1: migration 20270205800000 opens approval.request.bulk_act on the phone and recalculates the
 * stored channels of roles holding it (never widening a confirmed channel), with history, audit and authz bump.
 */
const FILE = 'prisma/migrations/20270205800000_phase10_bulk_approval_mobile/migration.sql';
function statements(): string[] {
  const sql = readFileSync(FILE, 'utf8').replace(/^--.*$/gm, '');
  const blocks = [...sql.matchAll(/(CREATE OR REPLACE FUNCTION[\s\S]*?\$\$;|DO \$\$[\s\S]*?END \$\$;)/g)].map(
    (m) => m[0],
  );
  const out: string[] = [];
  let rest = sql;
  for (const b of blocks) {
    const [head, tail] = rest.split(b) as [string, string];
    out.push(...head.split(/;\s*\n/), b);
    rest = tail;
  }
  out.push(...rest.split(/;\s*\n/));
  return out.map((s) => s.trim()).filter(Boolean);
}

describeDb('Phase 10 — bulk approval opens on the phone (migration, simulator report C1)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10BK');
  });
  afterAll(async () => h?.close());

  it('catalogue WEB → BOTH; a WEB-only role holding it asks for reconfirmation; BOTH roles untouched; idempotent', async () => {
    // the state before the migration
    await h.owner.permissionCatalogue.update({ where: { key: 'approval.request.bulk_act' }, data: { channel: 'WEB' } });
    const web = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'BULK_DESK',
        name: 'Bulk desk',
        status: 'ACTIVE',
        dataScope: 'ORG',
        permissionKeys: ['portal.org.access', 'approval.request.bulk_act'],
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    const mgr = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'MANAGER' } });
    const authz0 = (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).authzVersion;
    const run = () =>
      h.owner.$transaction(
        async (tx) => {
          for (const st of statements()) await tx.$executeRawUnsafe(st);
        },
        { timeout: 110_000, maxWait: 30_000 },
      );
    await run();
    expect(
      (await h.owner.permissionCatalogue.findUniqueOrThrow({ where: { key: 'approval.request.bulk_act' } })).channel,
    ).toBe('BOTH');
    const after = await h.owner.role.findUniqueOrThrow({ where: { id: web.id } });
    expect(after).toMatchObject({
      calculatedChannel: 'BOTH',
      confirmedChannel: 'WEB',
      status: 'RECONFIRMATION_REQUIRED',
      version: web.version + 1,
    });
    expect(
      await h.owner.roleVersion.count({ where: { roleId: web.id, action: 'channel_recalculated', actorUserId: null } }),
    ).toBe(1);
    expect(
      await h.owner.auditLog.count({
        where: { tenantId: A.tenantId, action: 'role.channel_recalculated', entityId: web.id },
      }),
    ).toBe(1);
    expect(await h.owner.role.findUniqueOrThrow({ where: { id: mgr.id } })).toMatchObject({
      version: mgr.version,
      calculatedChannel: mgr.calculatedChannel,
      status: mgr.status,
    });
    const authz1 = (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).authzVersion;
    expect(authz1).toBeGreaterThan(authz0);
    // twice: nothing more changes on roles
    await run();
    expect((await h.owner.role.findUniqueOrThrow({ where: { id: web.id } })).version).toBe(web.version + 1);
    expect(await h.owner.roleVersion.count({ where: { roleId: web.id, action: 'channel_recalculated' } })).toBe(1);
  }, 120_000);
});
