import { assertChangedDatesInRange, inYearRange } from '../common/date-range.js';
import type { RoleChangeSource } from './role-history.js';
import { Injectable } from '@nestjs/common';
import { correctionView } from './employee-profile.js';
import type { z } from 'zod';
import { AdminUsersService } from '../admin/admin-users.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type {
  CorrectionResolveRequest,
  EmployeeCreateRequest,
  EmployeeProfileFields,
  EmployeesQuery,
  EmployeeTerritoriesPutRequest,
  EmployeeUpdateRequest,
} from '../contracts/people.js';
import { CODE_COUNTERS, nextSequenceCode, peekSequenceCode } from '../org-setup/code-sequence.js';
import { Prisma, type User } from '../generated/prisma/client.js';
import { HierarchyService, type Ctx } from '../hierarchy/hierarchy.service.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { MastersService } from '../masters/masters.service.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { AuthzService, type EffectiveAuthz } from '../rbac/authz.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { EntitlementService, type TenantRef } from '../saas/entitlement.service.js';
import { deviceLimitsFor } from '../devices/devices.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';

type In<T extends z.ZodType> = z.output<T>;
type ProfileInput = Partial<z.output<typeof EmployeeProfileFields>>;

/** Counter row key of employee codes in entity_number_counters (not an entity key: double underscore). */
export const EMPLOYEE_COUNTER = CODE_COUNTERS.employee;
/** Profile fields → master list. */
export const PROFILE_LISTS = {
  departmentCode: 'department',
  designationCode: 'designation',
  gradeCode: 'grade',
  employmentTypeCode: 'employment_type',
} as const;

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const validToday = (day: IsoDay) => ({
  effectiveFrom: { lte: dayToDate(day) },
  OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(day) } }],
});

/**
 * Employees (PHASE7_CONTRACT §2 / §11.2): users + employee_profiles + territories (TERRITORY-tree node assignments,
 * primary + additional, effective-dated — the hierarchy is the one source of truth) + teams + employee ID pattern.
 */
@Injectable()
export class EmployeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: AdminUsersService,
    private readonly hierarchy: HierarchyService,
    private readonly masters: MastersService,
    private readonly orgSetup: OrgSetupService,
    private readonly scope: ScopeService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly tenants: TenantDirectoryService,
    private readonly policy: PolicyService,
    private readonly entitlements: EntitlementService,
  ) {}

  // ───────────────────────────── employee ID ─────────────────────────────

  /** Next employee code from the organization's pattern (counter row locked FOR UPDATE; existing codes skipped). */
  async nextCode(tx: Tx, tenantId: string, today: IsoDay): Promise<string | null> {
    const s = (await this.orgSetup.settingsOf(tx, tenantId)).employeeId;
    return nextSequenceCode(tx, tenantId, EMPLOYEE_COUNTER, s, today, async (code) =>
      Boolean(await tx.user.findFirst({ where: { employeeCode: code }, select: { id: true } })),
    );
  }

  /** Preview of the next code (does not consume it). */
  async peekCode(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const s = (await this.orgSetup.settingsOf(tx, auth.tenantId)).employeeId;
      return { employeeCode: await peekSequenceCode(tx, EMPLOYEE_COUNTER, s, todayIn(t.timezone)) };
    });
  }

  // ───────────────────────────── profile ─────────────────────────────

  /** Master-code checks of profile fields (unknown / inactive code → NOT_IN_LIST). */
  async profileIssues(
    tx: Tx,
    p: ProfileInput,
    prefix = 'profile',
    cache?: Map<string, Set<string>>,
  ): Promise<FieldIssue[]> {
    const issues: FieldIssue[] = [];
    for (const [field, list] of Object.entries(PROFILE_LISTS) as [keyof typeof PROFILE_LISTS, string][]) {
      const v = p[field];
      if (v === undefined || v === null) continue;
      let codes = cache?.get(list);
      if (!codes) {
        codes = new Set((await this.masters.activeCodes(tx, list)) ?? []);
        cache?.set(list, codes);
      }
      if (!codes.has(v)) issues.push({ path: `${prefix}.${field}`, code: 'NOT_IN_LIST', params: { list } });
    }
    return issues;
  }

  async upsertProfile(tx: Tx, tenantId: string, userId: string, p: ProfileInput) {
    // an old joining date outside the year range may come back unchanged; a changed one must be in range
    if (typeof p.joiningDate === 'string' && !inYearRange(p.joiningDate)) {
      const stored = await tx.employeeProfile.findUnique({
        where: { tenantId_userId: { tenantId, userId } },
        select: { joiningDate: true },
      });
      assertChangedDatesInRange([{ path: 'profile.joiningDate', next: p.joiningDate, stored: stored?.joiningDate }]);
    }
    const data = {
      ...(p.departmentCode !== undefined ? { departmentCode: p.departmentCode } : {}),
      ...(p.designationCode !== undefined ? { designationCode: p.designationCode } : {}),
      ...(p.gradeCode !== undefined ? { gradeCode: p.gradeCode } : {}),
      ...(p.employmentTypeCode !== undefined ? { employmentTypeCode: p.employmentTypeCode } : {}),
      ...(p.joiningDate !== undefined ? { joiningDate: p.joiningDate ? dayToDate(p.joiningDate) : null } : {}),
    };
    return tx.employeeProfile.upsert({
      where: { tenantId_userId: { tenantId, userId } },
      create: { tenantId, userId, ...data },
      update: { ...data, version: { increment: 1 }, updatedAt: new Date() },
    });
  }

  // ───────────────────────────── reads ─────────────────────────────

  private async rowsOf(tx: Tx, auth: AuthContext, users: User[], today: IsoDay) {
    const ids = users.map((u) => u.id);
    if (!ids.length) return [];
    const [base, profiles, teams, terr, managersVisible] = await Promise.all([
      this.users.rows(tx, users),
      tx.employeeProfile.findMany({ where: { userId: { in: ids } } }),
      tx.teamMembership.findMany({ where: { userId: { in: ids }, isPrimary: true, ...validToday(today) } }),
      tx.nodeUserAssignment.findMany({
        where: { userId: { in: ids }, treeKey: TERRITORY_TREE, isPrimary: true, ...validToday(today) },
      }),
      this.visibleManagers(tx, auth, users),
    ]);
    const teamRows = teams.length
      ? await tx.team.findMany({ where: { id: { in: [...new Set(teams.map((t) => t.teamId))] } } })
      : [];
    const nodes = terr.length
      ? await tx.hierarchyNode.findMany({ where: { id: { in: [...new Set(terr.map((t) => t.nodeId))] } } })
      : [];
    const prof = new Map(profiles.map((p) => [p.userId, p]));
    const teamOf = new Map(teams.map((t) => [t.userId, teamRows.find((r) => r.id === t.teamId)]));
    const nodeOf = new Map(terr.map((t) => [t.userId, nodes.find((n) => n.id === t.nodeId)]));
    return users.map((u, i) => {
      const p = prof.get(u.id);
      const t = teamOf.get(u.id);
      const n = nodeOf.get(u.id);
      const b = base[i]!;
      return {
        id: u.id,
        employeeCode: u.employeeCode,
        name: u.name,
        mobile: u.mobile,
        email: u.email,
        status: u.status,
        roleKeys: b.roleKeys,
        departmentCode: p?.departmentCode ?? null,
        designationCode: p?.designationCode ?? null,
        gradeCode: p?.gradeCode ?? null,
        employmentTypeCode: p?.employmentTypeCode ?? null,
        joiningDate: p?.joiningDate ? dateToDay(p.joiningDate) : null,
        team: t ? { id: t.id, name: t.name } : null,
        territory: n ? { nodeId: n.id, code: n.code, name: n.name } : null,
        manager: managersVisible.get(u.id) ?? null,
        profileConfirmedAt: u.profileConfirmedAt?.toISOString() ?? null,
        correctionOpen: obj(p?.correctionRequest).status === 'OPEN',
        createdAt: u.createdAt.toISOString(),
      };
    });
  }

  /** Manager name only when the caller may see the manager (no name leak, as GET /admin/users/:id). */
  private async visibleManagers(tx: Tx, auth: AuthContext, users: User[]) {
    const out = new Map<string, { id: string; name: string }>();
    const mgrIds = [...new Set(users.map((u) => u.reportsToUserId).filter((x): x is string => !!x))];
    if (!mgrIds.length) return out;
    const v = this.scope.visible(auth, PERM.employeeView);
    const visible = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT u.id::text AS id, u.full_name AS name FROM users u
       WHERE u.id = ANY(${mgrIds}::uuid[]) AND (${this.scope.sql(v, Prisma.sql`u.id`)} OR u.id = ${auth.userId}::uuid)`;
    const byId = new Map(visible.map((m) => [m.id, m]));
    for (const u of users) {
      const m = u.reportsToUserId ? byId.get(u.reportsToUserId) : undefined;
      if (m) out.set(u.id, m);
    }
    return out;
  }

  async list(auth: AuthContext, q: In<typeof EmployeesQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const today = await this.today(tx, auth.tenantId);
      const v = this.scope.visible(auth, PERM.employeeView);
      const like = q.search ? `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const d = dayToDate(today);
      const pf = (col: string, val: string | undefined) =>
        val
          ? Prisma.sql`AND EXISTS (SELECT 1 FROM employee_profiles p WHERE p.user_id = u.id AND ${Prisma.raw(`p.${col}`)} = ${val})`
          : Prisma.empty;
      const where = Prisma.sql`WHERE ${this.scope.sql(v, Prisma.sql`u.id`)}
        ${q.status ? Prisma.sql`AND u.status::text = ${q.status}` : Prisma.empty}
        ${like ? Prisma.sql`AND (u.full_name ILIKE ${like} OR u.employee_code ILIKE ${like} OR u.mobile LIKE ${like} OR u.email ILIKE ${like})` : Prisma.empty}
        ${pf('department_code', q.departmentCode)} ${pf('designation_code', q.designationCode)} ${pf('grade_code', q.gradeCode)}
        ${q.roleId ? Prisma.sql`AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = ${q.roleId}::uuid)` : Prisma.empty}
        ${
          q.teamId
            ? Prisma.sql`AND EXISTS (SELECT 1 FROM team_memberships m WHERE m.user_id = u.id AND m.team_id = ${q.teamId}::uuid
                 AND m.effective_from <= ${d} AND (m.effective_to IS NULL OR m.effective_to >= ${d}))`
            : Prisma.empty
        }
        ${
          q.territoryNodeId
            ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments a JOIN hierarchy_closure c ON c.descendant_id = a.node_id
                 WHERE a.user_id = u.id AND a.tree_key = ${TERRITORY_TREE} AND c.ancestor_id = ${q.territoryNodeId}::uuid
                   AND a.effective_from <= ${d} AND (a.effective_to IS NULL OR a.effective_to >= ${d}))`
            : Prisma.empty
        }
        ${
          q.correctionOpen === 'true'
            ? Prisma.sql`AND EXISTS (SELECT 1 FROM employee_profiles p WHERE p.user_id = u.id AND p.correction_request ->> 'status' = 'OPEN')`
            : Prisma.empty
        }`;
      const [{ n: total } = { n: 0 }] = await tx.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM users u ${where}`;
      const ids = (
        await tx.$queryRaw<{ id: string }[]>`SELECT u.id::text AS id FROM users u ${where}
          ORDER BY u.full_name ASC, u.id ASC LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`
      ).map((r) => r.id);
      const users = ids.length ? await tx.user.findMany({ where: { id: { in: ids } } }) : [];
      const byId = new Map(users.map((u) => [u.id, u]));
      return {
        total,
        items: await this.rowsOf(tx, auth, ids.map((i) => byId.get(i)!).filter(Boolean), today),
      };
    });
  }

  private async today(tx: Tx, tenantId: string): Promise<IsoDay> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return todayIn(t.timezone);
  }

  async territoriesOf(tx: Tx, userId: string, today: IsoDay, history = false) {
    const rows = await tx.nodeUserAssignment.findMany({
      where: {
        userId,
        treeKey: TERRITORY_TREE,
        ...(history ? {} : { OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(today) } }] }),
      },
      orderBy: [{ isPrimary: 'desc' }, { effectiveFrom: 'desc' }],
    });
    const nodes = rows.length
      ? await tx.hierarchyNode.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.nodeId))] } } })
      : [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    return rows
      .filter((r) => !r.effectiveTo || r.effectiveTo >= r.effectiveFrom)
      .map((r) => ({
        assignmentId: r.id,
        nodeId: r.nodeId,
        code: byId.get(r.nodeId)?.code ?? '',
        name: byId.get(r.nodeId)?.name ?? '',
        isPrimary: r.isPrimary,
        effectiveFrom: dateToDay(r.effectiveFrom),
        effectiveTo: r.effectiveTo ? dateToDay(r.effectiveTo) : null,
        version: r.version,
      }));
  }

  async teamsOf(tx: Tx, userId: string, today: IsoDay) {
    const rows = await tx.teamMembership.findMany({
      where: { userId, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(today) } }] },
      orderBy: { effectiveFrom: 'desc' },
    });
    const teams = rows.length
      ? await tx.team.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.teamId))] } } })
      : [];
    const byId = new Map(teams.map((t) => [t.id, t]));
    return rows.map((r) => ({
      membershipId: r.id,
      teamId: r.teamId,
      code: byId.get(r.teamId)?.code ?? '',
      name: byId.get(r.teamId)?.name ?? '',
      isPrimary: r.isPrimary,
      effectiveFrom: dateToDay(r.effectiveFrom),
      effectiveTo: r.effectiveTo ? dateToDay(r.effectiveTo) : null,
    }));
  }

  private async detailIn(
    tx: Tx,
    tenant: { id: string; authzVersion: number; entitlementVersion: number; timezone: string },
    auth: AuthContext,
    user: User,
  ) {
    const today = todayIn(tenant.timezone);
    const [row] = await this.rowsOf(tx, auth, [user], today);
    const [links, profile, eff] = await Promise.all([
      tx.userRole.findMany({ where: { userId: user.id }, select: { roleId: true } }),
      tx.employeeProfile.findUnique({ where: { tenantId_userId: { tenantId: auth.tenantId, userId: user.id } } }),
      this.authz.resolve(tx, tenant, user.id),
    ]);
    const roles = await tx.role.findMany({
      where: { id: { in: links.map((l) => l.roleId) }, deletedAt: null },
      orderBy: { key: 'asc' },
    });
    const cr = obj(profile?.correctionRequest);
    return {
      ...row!,
      roles: roles.map((r) => ({ id: r.id, key: r.key, name: r.name, status: r.status })),
      channels: eff.channels,
      customData: obj(user.customData),
      profile: {
        departmentCode: profile?.departmentCode ?? null,
        designationCode: profile?.designationCode ?? null,
        gradeCode: profile?.gradeCode ?? null,
        employmentTypeCode: profile?.employmentTypeCode ?? null,
        joiningDate: profile?.joiningDate ? dateToDay(profile.joiningDate) : null,
        version: profile?.version ?? 0,
      },
      correctionRequest: profile?.correctionRequest ? correctionView(cr) : null,
      territories: await this.territoriesOf(tx, user.id, today),
      teams: await this.teamsOf(tx, user.id, today),
      deviceLimit: await this.deviceLimitOf(tx, tenant, auth, user.id),
      version: user.version,
    };
  }

  /** Only for a caller who may see this person's devices (`device.record.view` and its data scope). */
  private async deviceLimitOf(tx: Tx, tenant: TenantRef, auth: AuthContext, userId: string) {
    const held = RequestContext.get()?.scopes?.has(PERM.deviceView);
    if (!held || !(await this.scope.isVisible(tx, this.scope.visible(auth, PERM.deviceView), userId))) return null;
    const limits = await deviceLimitsFor(tx, this.policy, this.entitlements, tenant, [userId]);
    return { ...limits.get(userId)!, activeDevices: await tx.device.count({ where: { userId, status: 'ACTIVE' } }) };
  }

  private async tenantRef(tenantId: string) {
    const t = await this.tenants.findById(tenantId);
    if (!t) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    return t;
  }

  async detail(auth: AuthContext, id: string) {
    const tenant = await this.tenantRef(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id } });
      if (!user) throw new AppError('NOT_FOUND', 'Employee not found');
      await this.scope.assertVisible(tx, this.scope.visible(auth, PERM.employeeView), id, 'Employee');
      return this.detailIn(tx, tenant, auth, user);
    });
  }

  // ───────────────────────────── create / update ─────────────────────────────

  /**
   * POST /admin/employees — user (POST /admin/users rules: quota, grantable roles, unique mobile / code, custom
   * fields) + profile + ORG_REPORTING placement + TERRITORY primary / additional + team + calendar, ONE transaction.
   */
  async create(auth: AuthContext, input: In<typeof EmployeeCreateRequest>, held: ReadonlySet<string>) {
    if ((input.placement || input.territories) && !held.has(PERM.hierarchyAssign))
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.hierarchyAssign });
    if (input.calendarId && !held.has(PERM.calendarManage))
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.calendarManage });
    const tenantRef = await this.tenantRef(auth.tenantId);
    try {
      return await this.hierarchy.run(
        auth,
        async (ctx) => {
          const res = await this.createIn(ctx, tenantRef, input);
          return this.detailIn(ctx.tx, tenantRef, auth, res.user);
        },
        60_000,
      );
    } catch (e) {
      if (isUniqueViolation(e))
        throw new AppError('DUPLICATE', 'A user with this employee code already exists', { field: 'employeeCode' });
      throw e;
    }
  }

  /** In-transaction create (API and import). */
  async createIn(
    ctx: Ctx,
    tenantRef: { id: string; authzVersion: number; entitlementVersion: number; timezone: string },
    input: In<typeof EmployeeCreateRequest>,
    opts: { actor?: EffectiveAuthz; listCache?: Map<string, Set<string>>; roleSource?: RoleChangeSource } = {},
  ) {
    const { tx, auth } = ctx;
    const issues = await this.profileIssues(tx, input.profile ?? {}, 'profile', opts.listCache);
    if (input.teamId && !(await tx.team.findFirst({ where: { id: input.teamId, deletedAt: null, active: true } })))
      issues.push({ path: 'teamId', code: 'NOT_FOUND' });
    if (
      input.calendarId &&
      !(await tx.calendar.findFirst({ where: { id: input.calendarId, deletedAt: null, active: true } }))
    )
      issues.push({ path: 'calendarId', code: 'NOT_FOUND' });
    if (issues.length) throw invalid('Invalid employee', issues);
    const employeeCode = input.employeeCode ?? (await this.nextCode(tx, auth.tenantId, ctx.today));
    if (!employeeCode)
      throw invalid('Employee code is required (automatic IDs are off)', [{ path: 'employeeCode', code: 'REQUIRED' }]);
    if (
      await tx.user.findFirst({
        where: { employeeCode: { equals: employeeCode, mode: 'insensitive' } },
        select: { id: true },
      })
    )
      throw new AppError('DUPLICATE', 'A user with this employee code already exists', { field: 'employeeCode' });
    if (
      input.email &&
      (await tx.user.count({
        where: { status: { not: 'EXITED' }, email: { equals: input.email, mode: 'insensitive' } },
      }))
    )
      throw new AppError('DUPLICATE', 'This e-mail is already used by another user', { field: 'email' });
    const { user, row } = await this.users.createIn(
      tx,
      auth,
      tenantRef,
      ctx.tenant,
      {
        employeeCode,
        name: input.name,
        mobile: input.mobile,
        ...(input.email ? { email: input.email } : {}),
        roleKeys: input.roleKeys,
        ...(input.placement ? { placement: input.placement } : {}),
        ...(input.customData ? { customData: input.customData } : {}),
      },
      { actor: opts.actor, roleSource: opts.roleSource, reason: input.reason ?? null },
    );
    await this.upsertProfile(tx, auth.tenantId, user.id, input.profile ?? {});
    await tx.employeeStatusHistory.create({
      data: {
        tenantId: auth.tenantId,
        userId: user.id,
        fromStatus: null,
        toStatus: 'ACTIVE',
        effectiveOn: dayToDate(ctx.today),
        reason: input.reason ?? 'Created',
        actorUserId: auth.userId,
      },
    });
    if (input.territories)
      await this.setTerritoriesIn(
        ctx,
        user.id,
        input.territories,
        input.placement?.effectiveFrom ?? ctx.today,
        input.reason ?? `Created (${employeeCode})`,
        true,
      );
    if (input.teamId)
      await tx.teamMembership.create({
        data: {
          tenantId: auth.tenantId,
          teamId: input.teamId,
          userId: user.id,
          isPrimary: true,
          effectiveFrom: dayToDate(ctx.today),
          createdBy: auth.userId,
        },
      });
    if (input.calendarId)
      await this.orgSetup.setEmployeeCalendarIn(
        tx,
        auth,
        user.id,
        input.calendarId,
        ctx.today,
        input.reason ?? 'Created',
        ctx.today,
      );
    return { user, row };
  }

  /** PATCH /admin/employees/:id — name, e-mail, profile, custom fields (user version, audited). */
  async update(auth: AuthContext, id: string, input: In<typeof EmployeeUpdateRequest>) {
    const tenant = await this.tenantRef(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id } });
      if (!user) throw new AppError('NOT_FOUND', 'Employee not found');
      await this.scope.assertVisible(tx, this.scope.visible(auth, PERM.employeeEdit), id, 'Employee');
      if (user.version !== input.version)
        throw new AppError('CONFLICT', 'The employee was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: user.version,
        });
      const issues = await this.profileIssues(tx, input.profile ?? {});
      if (issues.length) throw invalid('Invalid employee', issues);
      if (
        input.email &&
        (await tx.user.count({
          where: { id: { not: id }, status: { not: 'EXITED' }, email: { equals: input.email, mode: 'insensitive' } },
        }))
      )
        throw new AppError('DUPLICATE', 'This e-mail is already used by another user', { field: 'email' });
      const before = await this.detailIn(tx, tenant, auth, user);
      const customData =
        input.customData !== undefined
          ? await this.users.userCustomData(tx, auth.tenantId, input.customData, user.customData)
          : undefined;
      const updated = await tx.user.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
          ...(customData !== undefined ? { customData } : {}),
          version: { increment: 1 },
        },
      });
      if (input.profile) await this.upsertProfile(tx, auth.tenantId, id, input.profile);
      const after = await this.detailIn(tx, tenant, auth, updated);
      const pick = (d: typeof before) => ({
        name: d.name,
        email: d.email,
        profile: d.profile,
        customData: d.customData,
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'employee.updated',
        entity: 'user',
        entityId: id,
        before: pick(before),
        after: pick(after),
        reason: input.reason,
      });
      return after;
    });
  }

  // ───────────────────────────── territories ─────────────────────────────

  async territories(auth: AuthContext, id: string, history: boolean) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (!(await tx.user.findUnique({ where: { id }, select: { id: true } })))
        throw new AppError('NOT_FOUND', 'Employee not found');
      await this.scope.assertVisible(tx, this.scope.visible(auth, PERM.employeeView), id, 'Employee');
      const today = await this.today(tx, auth.tenantId);
      return {
        userId: id,
        current: await this.territoriesOf(tx, id, today),
        history: history ? await this.territoriesOf(tx, id, today, true) : [],
      };
    });
  }

  async putTerritories(auth: AuthContext, id: string, input: In<typeof EmployeeTerritoriesPutRequest>) {
    return this.hierarchy.run(auth, async (ctx) => {
      if (!(await ctx.tx.user.findUnique({ where: { id }, select: { id: true } })))
        throw new AppError('NOT_FOUND', 'Employee not found');
      // the action needs both permissions, so both must cover the person (DATA_SCOPE_RULES §2)
      await this.scope.assertVisible(
        ctx.tx,
        this.scope.visible(auth, [PERM.employeeEdit, PERM.hierarchyAssign]),
        id,
        'Employee',
      );
      await this.setTerritoriesIn(ctx, id, input, input.effectiveFrom ?? ctx.today, input.reason, false);
      return { userId: id, current: await this.territoriesOf(ctx.tx, id, ctx.today), history: [] };
    });
  }

  /**
   * Primary + additional TERRITORY nodes from `from` (hierarchy rules: node scope, quotas, back-dating, escalation):
   * a different primary = transfer (old row closed the day before), removed additional rows end the day before,
   * new ones start on `from`. Unchanged rows are kept (history intact).
   */
  async setTerritoriesIn(
    ctx: Ctx,
    userId: string,
    want: { primaryNodeId: string | null; additionalNodeIds: string[] },
    from: IsoDay,
    reason: string,
    newUser: boolean,
  ) {
    const { tx } = ctx;
    const additional = [...new Set(want.additionalNodeIds)].filter((n) => n !== want.primaryNodeId);
    const nodes = await tx.hierarchyNode.findMany({
      where: { id: { in: [...additional, ...(want.primaryNodeId ? [want.primaryNodeId] : [])] }, deletedAt: null },
      select: { id: true, treeKey: true },
    });
    const bad = [...additional, ...(want.primaryNodeId ? [want.primaryNodeId] : [])].filter(
      (n) => nodes.find((x) => x.id === n)?.treeKey !== TERRITORY_TREE,
    );
    if (bad.length)
      throw invalid(
        'Territory nodes only',
        bad.map((n) => ({ path: 'territories', code: 'NOT_A_TERRITORY_NODE', params: { nodeId: n } })),
      );
    const open = await tx.nodeUserAssignment.findMany({
      where: {
        userId,
        treeKey: TERRITORY_TREE,
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(from) } }],
      },
    });
    const live = open.filter((r) => !r.effectiveTo || r.effectiveTo >= r.effectiveFrom);
    const primary = live.find((r) => r.isPrimary && !r.effectiveTo) ?? null;
    // additional rows to end first (a node moving from additional to primary must be free)
    for (const r of live.filter((x) => !x.isPrimary && !x.effectiveTo && !additional.includes(x.nodeId)))
      await this.hierarchy.endAssignmentIn(ctx, r.id, { version: r.version, effectiveTo: addDays(from, -1), reason });
    if (want.primaryNodeId && primary?.nodeId !== want.primaryNodeId) {
      if (primary)
        await this.hierarchy.transferIn(ctx, userId, {
          treeKey: TERRITORY_TREE,
          toNodeId: want.primaryNodeId,
          effectiveFrom: from,
          reason,
        });
      else
        await this.hierarchy.assignIn(
          ctx,
          { nodeId: want.primaryNodeId, userId, isPrimary: true, effectiveFrom: from, reason },
          { newUser },
        );
    } else if (!want.primaryNodeId && primary) {
      await this.hierarchy.endAssignmentIn(ctx, primary.id, {
        version: primary.version,
        effectiveTo: addDays(from, -1),
        reason,
      });
    }
    const keep = new Set(live.filter((x) => !x.isPrimary && !x.effectiveTo).map((x) => x.nodeId));
    for (const n of additional.filter((x) => !keep.has(x)))
      await this.hierarchy.assignIn(
        ctx,
        { nodeId: n, userId, isPrimary: false, effectiveFrom: from, reason },
        { newUser },
      );
  }

  // ───────────────────────────── profile corrections / me ─────────────────────────────

  async resolveCorrection(auth: AuthContext, id: string, input: In<typeof CorrectionResolveRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.scope.assertVisible(tx, this.scope.visible(auth, PERM.employeeEdit), id, 'Employee');
      const p = await tx.employeeProfile.findUnique({
        where: { tenantId_userId: { tenantId: auth.tenantId, userId: id } },
      });
      const cr = obj(p?.correctionRequest);
      if (!p || cr.status !== 'OPEN')
        throw new AppError('INVALID_TRANSITION', 'There is no open correction request', { status: cr.status ?? null });
      const next = {
        ...cr,
        status: 'RESOLVED',
        resolvedAt: new Date().toISOString(),
        resolvedBy: auth.userId,
        resolution: input.resolution,
      };
      await tx.employeeProfile.update({
        where: { id: p.id },
        data: { correctionRequest: next, version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'employee.correction_resolved',
        entity: 'user',
        entityId: id,
        before: cr,
        after: next,
        reason: input.reason,
      });
      return correctionView(next);
    });
  }

  /** The hierarchy service (import handler placements). */
  get hierarchyRef(): HierarchyService {
    return this.hierarchy;
  }

  /** Employee calendar from a day (in-transaction; import). */
  setCalendarIn(tx: Tx, auth: AuthContext, userId: string, calendarId: string, from: IsoDay, reason: string) {
    return this.orgSetup.setEmployeeCalendarIn(tx, auth, userId, calendarId, from, reason, from);
  }
}
