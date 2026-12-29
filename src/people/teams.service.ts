import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { TeamCreateRequest, TeamMembersRequest, TeamsQuery, TeamUpdateRequest } from '../contracts/people.js';
import { Prisma, type Team } from '../generated/prisma/client.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';

type In<T extends z.ZodType> = z.output<T>;

/**
 * Teams + effective-dated memberships (PHASE7_CONTRACT §2 / §11.2). Teams are organization-wide definitions
 * (team.record.view / manage); member changes need the members to be in the caller's employee.record.edit scope.
 * One PRIMARY team per person at a time: adding a primary membership ends the previous one the day before.
 */
@Injectable()
export class TeamsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
  ) {}

  private async today(tx: Tx, tenantId: string): Promise<IsoDay> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return todayIn(t.timezone);
  }

  private async views(tx: Tx, teams: Team[], today: IsoDay) {
    if (!teams.length) return [];
    const ids = teams.map((t) => t.id);
    const counts = await tx.$queryRaw<{ team_id: string; n: number }[]>`
      SELECT team_id::text, count(*)::int AS n FROM team_memberships
       WHERE team_id = ANY(${ids}::uuid[]) AND effective_from <= ${dayToDate(today)}
         AND (effective_to IS NULL OR effective_to >= ${dayToDate(today)}) GROUP BY team_id`;
    const leads = await tx.user.findMany({
      where: { id: { in: teams.map((t) => t.leadUserId).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const nodes = await tx.hierarchyNode.findMany({
      where: { id: { in: teams.map((t) => t.territoryNodeId).filter((x): x is string => !!x) } },
      select: { id: true, code: true, name: true },
    });
    return teams.map((t) => {
      const n = nodes.find((x) => x.id === t.territoryNodeId);
      return {
        id: t.id,
        code: t.code,
        name: t.name,
        labels: t.labels as Record<string, string>,
        lead: leads.find((l) => l.id === t.leadUserId) ?? null,
        territory: n ? { nodeId: n.id, code: n.code, name: n.name } : null,
        active: t.active,
        memberCount: counts.find((c) => c.team_id === t.id)?.n ?? 0,
        version: t.version,
      };
    });
  }

  list(auth: AuthContext, q: In<typeof TeamsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const teams = await tx.team.findMany({
        where: {
          deletedAt: null,
          ...(q.active ? { active: q.active === 'true' } : {}),
          ...(q.search
            ? {
                OR: [
                  { name: { contains: q.search, mode: 'insensitive' as const } },
                  { code: { contains: q.search, mode: 'insensitive' as const } },
                ],
              }
            : {}),
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      return this.views(tx, teams, await this.today(tx, auth.tenantId));
    });
  }

  private async live(tx: Tx, id: string) {
    const t = await tx.team.findFirst({ where: { id, deletedAt: null } });
    if (!t) throw new AppError('NOT_FOUND', 'Team not found');
    return t;
  }

  get(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const [v] = await this.views(tx, [await this.live(tx, id)], await this.today(tx, auth.tenantId));
      return v!;
    });
  }

  private async refIssues(
    tx: Tx,
    auth: AuthContext,
    input: { leadUserId?: string | null; territoryNodeId?: string | null },
  ) {
    const issues: FieldIssue[] = [];
    // Security L3: the lead must be an active employee inside the caller's employee.record.view scope, the territory
    // a node inside the caller's team.record.manage scope (out of scope = NOT_FOUND / OUT_OF_SCOPE, no existence leak)
    if (
      input.leadUserId &&
      (!(await tx.user.findFirst({ where: { id: input.leadUserId, status: 'ACTIVE' } })) ||
        !(await this.scope.isVisible(tx, this.scope.visible(auth, PERM.employeeView), input.leadUserId)))
    )
      issues.push({ path: 'leadUserId', code: 'NOT_FOUND' });
    if (input.territoryNodeId) {
      const n = await tx.hierarchyNode.findFirst({ where: { id: input.territoryNodeId, deletedAt: null } });
      if (n?.treeKey !== TERRITORY_TREE) issues.push({ path: 'territoryNodeId', code: 'NOT_A_TERRITORY_NODE' });
      else if (
        !(await this.scope.isNodeVisible(
          tx,
          this.scope.visible(auth, PERM.teamManage),
          TERRITORY_TREE,
          input.territoryNodeId,
        ))
      )
        issues.push({ path: 'territoryNodeId', code: 'OUT_OF_SCOPE' });
    }
    if (issues.length) throw invalid('Invalid team', issues);
  }

  private async changed(
    tx: Tx,
    auth: AuthContext,
    action: string,
    id: string,
    before: unknown,
    after: unknown,
    reason: string,
  ) {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: `team.${action}`,
      entity: 'team',
      entityId: id,
      before,
      after,
      reason,
    });
    await this.config.bump(tx, auth.tenantId, {
      changeType: `team.${action}`,
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
  }

  async create(auth: AuthContext, input: In<typeof TeamCreateRequest>) {
    try {
      return await this.prisma.withTenant(auth.tenantId, async (tx) => {
        await this.refIssues(tx, auth, input);
        const t = await tx.team.create({
          data: {
            tenantId: auth.tenantId,
            code: input.code,
            name: input.name,
            labels: input.labels ?? {},
            leadUserId: input.leadUserId ?? null,
            territoryNodeId: input.territoryNodeId ?? null,
            createdBy: auth.userId,
          },
        });
        const [v] = await this.views(tx, [t], await this.today(tx, auth.tenantId));
        await this.changed(tx, auth, 'created', t.id, null, v, input.reason);
        return v!;
      });
    } catch (e) {
      if (isUniqueViolation(e))
        throw new AppError('DUPLICATE', 'A team with this code already exists', { field: 'code' });
      throw e;
    }
  }

  update(auth: AuthContext, id: string, input: In<typeof TeamUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const today = await this.today(tx, auth.tenantId);
      const cur = await this.live(tx, id);
      if (cur.version !== input.version)
        throw new AppError('CONFLICT', 'The team was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: cur.version,
        });
      await this.refIssues(tx, auth, input);
      const [before] = await this.views(tx, [cur], today);
      const t = await tx.team.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.labels !== undefined ? { labels: input.labels } : {}),
          ...(input.leadUserId !== undefined ? { leadUserId: input.leadUserId } : {}),
          ...(input.territoryNodeId !== undefined ? { territoryNodeId: input.territoryNodeId } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      // Deactivating a team ends today's memberships (history kept).
      if (input.active === false && cur.active)
        await tx.teamMembership.updateMany({
          where: { teamId: id, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(today) } }] },
          data: { effectiveTo: dayToDate(addDays(today, -1)) },
        });
      const [after] = await this.views(tx, [t], today);
      await this.changed(tx, auth, 'updated', id, before, after, input.reason);
      return after!;
    });
  }

  members(auth: AuthContext, id: string, history: boolean) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.live(tx, id);
      const today = await this.today(tx, auth.tenantId);
      const v = this.scope.visible(auth, PERM.employeeView);
      const rows = await tx.$queryRaw<
        { id: string; user_id: string; name: string; code: string; is_primary: boolean; f: Date; t: Date | null }[]
      >`SELECT m.id::text, m.user_id::text, u.full_name AS name, u.employee_code AS code, m.is_primary,
                m.effective_from AS f, m.effective_to AS t
           FROM team_memberships m JOIN users u ON u.id = m.user_id
          WHERE m.team_id = ${id}::uuid AND ${this.scope.sql(v, Prisma.sql`u.id`)}
            ${history ? Prisma.empty : Prisma.sql`AND (m.effective_to IS NULL OR m.effective_to >= ${dayToDate(today)})`}
            AND (m.effective_to IS NULL OR m.effective_to >= m.effective_from)
          ORDER BY u.full_name, m.effective_from DESC`;
      return rows.map((r) => ({
        membershipId: r.id,
        userId: r.user_id,
        name: r.name,
        employeeCode: r.code,
        isPrimary: r.is_primary,
        effectiveFrom: dateToDay(r.f),
        effectiveTo: r.t ? dateToDay(r.t) : null,
      }));
    });
  }

  /** POST /admin/teams/:id/members — add / remove members from a day (removal ends the day before). */
  setMembers(auth: AuthContext, id: string, input: In<typeof TeamMembersRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const team = await this.live(tx, id);
      if (!team.active && input.add.length)
        throw new AppError('INVALID_TRANSITION', 'The team is inactive', { reason: 'TEAM_INACTIVE' });
      const today = await this.today(tx, auth.tenantId);
      const from = input.effectiveFrom ?? today;
      if (from < today)
        throw invalid('Membership changes start today or later', [{ path: 'effectiveFrom', code: 'IN_PAST' }]);
      // the action needs both permissions, so both must cover the person (DATA_SCOPE_RULES §2)
      const v = this.scope.visible(auth, [PERM.teamManage, PERM.employeeEdit]);
      for (const u of [...input.add.map((a) => a.userId), ...input.remove]) {
        await this.scope.assertVisible(tx, v, u, 'Employee');
      }
      await this.applyMembers(tx, auth, id, input.add, input.remove, from);
      await this.changed(
        tx,
        auth,
        'members_changed',
        id,
        null,
        { add: input.add, remove: input.remove, from },
        input.reason,
      );
      return { teamId: id, added: input.add.length, removed: input.remove.length };
    });
  }

  /** In-transaction membership change (API, employee import, transfer wizard). */
  async applyMembers(
    tx: Tx,
    auth: { tenantId: string; userId: string },
    teamId: string,
    add: { userId: string; isPrimary: boolean }[],
    remove: string[],
    from: IsoDay,
  ) {
    const end = dayToDate(addDays(from, -1));
    const fromDate = dayToDate(from);
    for (const userId of remove) {
      await tx.teamMembership.deleteMany({ where: { teamId, userId, effectiveFrom: { gte: fromDate } } });
      await tx.teamMembership.updateMany({
        where: { teamId, userId, OR: [{ effectiveTo: null }, { effectiveTo: { gte: fromDate } }] },
        data: { effectiveTo: end },
      });
    }
    for (const a of add) {
      const users = await tx.user.findFirst({ where: { id: a.userId, status: 'ACTIVE' }, select: { id: true } });
      if (!users)
        throw invalid('Only active people can join a team', [
          { path: 'add', code: 'NOT_ACTIVE', params: { userId: a.userId } },
        ]);
      const same = await tx.teamMembership.findFirst({
        where: { teamId, userId: a.userId, OR: [{ effectiveTo: null }, { effectiveTo: { gte: fromDate } }] },
      });
      if (same && same.isPrimary === a.isPrimary) continue;
      if (same) {
        await tx.teamMembership.deleteMany({ where: { id: same.id, effectiveFrom: { gte: fromDate } } });
        await tx.teamMembership.updateMany({ where: { id: same.id }, data: { effectiveTo: end } });
      }
      if (a.isPrimary) {
        // one primary team at a time: the previous primary (other team) ends the day before
        await tx.teamMembership.deleteMany({
          where: { userId: a.userId, isPrimary: true, teamId: { not: teamId }, effectiveFrom: { gte: fromDate } },
        });
        await tx.teamMembership.updateMany({
          where: {
            userId: a.userId,
            isPrimary: true,
            teamId: { not: teamId },
            OR: [{ effectiveTo: null }, { effectiveTo: { gte: fromDate } }],
          },
          data: { effectiveTo: end },
        });
      }
      await tx.teamMembership.create({
        data: {
          tenantId: auth.tenantId,
          teamId,
          userId: a.userId,
          isPrimary: a.isPrimary,
          effectiveFrom: fromDate,
          createdBy: auth.userId,
        },
      });
    }
  }
}
