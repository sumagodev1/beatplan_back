/**
 * Idempotent upgrades of an EXISTING DEMO database whose create-only seed steps ran with older seed data (2026-12-17).
 * Every step checks that the row is still exactly what the older seed wrote, so data changed since then by a person
 * (web / mobile / import) is never touched, and goes through the normal service so history / audit / outbox are kept.
 */
import { AuditService } from '../src/common/audit/audit.service.js';
import { RequestContext } from '../src/common/context/request-context.js';
import type { AuthContext } from '../src/common/decorators/auth-context.js';
import { addDays, dateToDay, todayIn } from '../src/common/dates.js';
import { OutboxService } from '../src/common/outbox/outbox.service.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { BeatsService } from '../src/beats/beats.service.js';
import { type PrismaService, withTenantTx } from '../src/prisma/prisma.service.js';
import { PERM } from '../src/rbac/permission-keys.js';
import { ScopeService } from '../src/rbac/scope.service.js';

/** Start day of the seed's original beat assignments (seedDemoBeats). */
const SEED_ASSIGNMENT_FROM = '2026-01-01';

export type UpgradeResult = 'UPGRADED' | 'ALREADY_DONE' | 'SKIPPED';

/**
 * Beat NSK-B3 belongs to Rahul's team NSK-FIELD-1 (DECISIONS_LOG 2026-12-16). DEMO databases seeded before that hold a
 * direct USER assignment to Rahul. When — and only when — the beat's only current assignment is still that seed
 * assignment (plus, after an interrupted run, the TEAM assignment this step opens), it opens a TEAM assignment from
 * today and ends the USER one yesterday, through BeatsService.assign / unassign (beat version bump, beat_history,
 * audit, outbox), acting as the organization admin with ORG scope.
 */
export async function upgradeDemoBeatTeamAssignment(
  prisma: PrismaClient,
  t: { tenantId: string; tenantCode: string; adminId: string; fieldUserId: string; beatId: string; teamCode: string },
): Promise<UpgradeResult> {
  const beat = await prisma.beat.findFirst({ where: { tenantId: t.tenantId, id: t.beatId, deletedAt: null } });
  const team = await prisma.team.findFirst({ where: { tenantId: t.tenantId, code: t.teamCode, deletedAt: null } });
  if (!beat || !team) return 'SKIPPED';
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: t.tenantId }, select: { timezone: true } });
  const today = todayIn(tenant.timezone);
  const current = (await prisma.beatAssignment.findMany({ where: { tenantId: t.tenantId, beatId: beat.id } })).filter(
    (a) => a.effectiveTo === null || dateToDay(a.effectiveTo) >= today,
  );
  const isSeedUser = (a: (typeof current)[number]) =>
    a.kind === 'USER' &&
    a.userId === t.fieldUserId &&
    a.effectiveTo === null &&
    a.createdBy === null &&
    a.reason === 'Seed' &&
    dateToDay(a.effectiveFrom) === SEED_ASSIGNMENT_FROM;
  const isTeam = (a: (typeof current)[number]) => a.kind === 'TEAM' && a.teamId === team.id;
  const seedUser = current.filter(isSeedUser);
  const teams = current.filter(isTeam);
  if (!seedUser.length) return teams.length === current.length && teams.length > 0 ? 'ALREADY_DONE' : 'SKIPPED';
  // anything else assigned since (a person changed it) → leave it alone
  if (seedUser.length !== 1 || current.length !== seedUser.length + teams.length) return 'SKIPPED';

  const prismaService = {
    withTenant: (tenantId: string, fn: Parameters<typeof withTenantTx>[2], opts?: Parameters<typeof withTenantTx>[3]) =>
      withTenantTx(prisma, tenantId, fn, opts),
  } as unknown as PrismaService;
  // assign / unassign use only prisma, scope, audit and outbox (customers / transfer / org setup serve other actions)
  const beats = new BeatsService(
    prismaService,
    new ScopeService(),
    new AuditService(),
    new OutboxService(),
    undefined as never,
    undefined as never,
    undefined as never,
  );
  const auth: AuthContext = { tenantId: t.tenantId, tenantCode: t.tenantCode, userId: t.adminId, sessionId: 'seed' };
  const org = { scope: 'ORG' as const, maxDepth: null };
  const scopes = new Map([
    [PERM.beatAssign, org],
    [PERM.beatView, org],
    [PERM.customerView, org],
  ]);
  const reason = 'Seed upgrade: beat covered by the field team';
  await RequestContext.run(
    { requestId: 'seed-upgrade', tenantId: t.tenantId, tenantCode: t.tenantCode, userId: t.adminId, scopes },
    async () => {
      if (!teams.length) {
        const b = await prisma.beat.findUniqueOrThrow({ where: { id: beat.id } });
        await beats.assign(auth, beat.id, {
          kind: 'TEAM',
          targetId: team.id,
          effectiveFrom: today,
          version: b.version,
          reason,
          confirmImpact: true,
        });
      }
      const b = await prisma.beat.findUniqueOrThrow({ where: { id: beat.id } });
      await beats.unassign(auth, beat.id, seedUser[0]!.id, {
        effectiveTo: addDays(today, -1),
        version: b.version,
        reason,
        confirmImpact: true,
      });
    },
  );
  return 'UPGRADED';
}

/** The permissions of Phase 11 for an organization admin (migration 20270207100000_phase11_access). */
const PHASE11_ADMIN_KEYS = [
  PERM.dashboardTemplateManage,
  PERM.kpiDefinitionManage,
  PERM.reportDataView,
  PERM.reportViewShare,
] as const;
const PHASE11_KEYS_REASON = 'Sumago seed update (Phase 11): + ';

/**
 * DEMO only: the four new permissions for the role ORG_ADMIN. The migration leaves a role alone that a person has
 * edited; in DEMO those edits are the cleaned-up role changes of our own live tests, so its admin could open neither
 * the KPI definitions nor the dashboards. Real organizations decide this themselves (roles screen).
 *
 * Only adds, and only once: a role that already has them, or a permission somebody took away afterwards, stays as it
 * is. A role without a web channel is skipped: its channel must never change here.
 */
export async function upgradeDemoAdminKeys(prisma: PrismaClient, tenantId: string): Promise<UpgradeResult> {
  return withTenantTx(prisma, tenantId, async (tx) => {
    const [role] = await tx.$queryRaw<{ id: string; keys: string[]; channel: string | null }[]>`
      SELECT id::text, permission_keys AS keys, confirmed_channel AS channel FROM roles
       WHERE tenant_id = ${tenantId}::uuid AND key = 'ORG_ADMIN' AND is_system_role AND deleted_at IS NULL FOR UPDATE`;
    if (!role || (role.channel !== 'WEB' && role.channel !== 'BOTH')) return 'SKIPPED';
    const missing = PHASE11_ADMIN_KEYS.filter((k) => !role.keys.includes(k));
    const before = await tx.roleVersion.findFirst({
      where: { roleId: role.id, reason: { startsWith: PHASE11_KEYS_REASON } },
      select: { id: true },
    });
    if (!missing.length || before) return 'ALREADY_DONE';
    const r = await tx.role.update({
      where: { id: role.id },
      data: { permissionKeys: [...new Set([...role.keys, ...missing])].sort(), version: { increment: 1 } },
    });
    await tx.roleVersion.create({
      data: {
        tenantId,
        roleId: r.id,
        version: r.version,
        action: 'permissions_changed',
        snapshot: {
          key: r.key,
          name: r.name,
          description: r.description,
          status: r.status,
          dataScope: r.dataScope,
          scopeMaxDepth: r.scopeMaxDepth,
          permissionKeys: r.permissionKeys,
          calculatedChannel: r.calculatedChannel,
          confirmedChannel: r.confirmedChannel,
          policyPriority: r.policyPriority,
          version: r.version,
        },
        actorUserId: null,
        reason: `${PHASE11_KEYS_REASON}${missing.join(', ')}`,
      },
    });
    // every session reads its menu and permissions again
    await tx.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
    return 'UPGRADED';
  });
}
