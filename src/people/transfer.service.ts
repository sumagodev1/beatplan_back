import { Injectable, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, startOfDayIn, type IsoDay } from '../common/dates.js';
import { HANDED_OVER } from '../contracts/system-reason.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { DEVICE_REVOKED_REASON, USER_DEACTIVATED_REASON } from '../common/guards/session-state.js';
import { UserLifecycleHooks } from '../common/lifecycle/user-lifecycle.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { EmployeeExitRequest, EmployeeTransferRequest, Reassignment } from '../contracts/people.js';
import { Prisma } from '../generated/prisma/client.js';
import { HierarchyService, type Ctx } from '../hierarchy/hierarchy.service.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../hierarchy/hierarchy-sql.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { AuthzService } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { keepRoleManagers } from '../rbac/role-managers.js';
import { ScopeService } from '../rbac/scope.service.js';
import { EmployeesService } from './employees.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { entityPermissionKey } from '../entities/entity-permissions.js';
import { TeamsService } from './teams.service.js';
import { contactWarnings, phoneContact, unsentAfter, type WorkingDaysProvider } from './phone-contact.js';
import { endRoleGrants, roleHistoryOf, rolesBetween } from './role-history.js';

type In<T extends z.ZodType> = z.output<T>;
export type Mode = 'KEEP' | 'REASSIGN' | 'UNASSIGN';
export type MoveWarning = { code: string; params: Record<string, unknown> };
type Move = { kind: 'TRANSFER' | 'DEACTIVATE' | 'EXIT'; from: IsoDay };
const rank = (t: 'STATUS' | 'TRANSFER' | 'EXIT') => (t === 'STATUS' ? 1 : 0);

/**
 * One kind of open work a person holds (PHASE7_CONTRACT §2 transfer / exit wizards). Later modules register their own
 * (beats) or replace a built-in one (customers gain assignment history in module 5) with `TransferService.register`.
 */
export interface DependentGroupDef {
  readonly key: string;
  readonly modes: Mode[];
  readonly defaultTransferMode: Mode;
  readonly defaultExitMode: Mode;
  /** Module of the items (security M3): a group whose module is off is skipped — never listed, counted or moved. */
  readonly module?: string;
  /**
   * The group can hand over from a FUTURE effective day (its items are dated: beats, visits). Others (customers,
   * records) change hands at once, so a future-dated REASSIGN / UNASSIGN is refused (review M5).
   */
  readonly datedHandover?: boolean;
  /**
   * Permissions needed to REASSIGN / UNASSIGN the person's items (security M3; KEEP needs none). The actor must hold
   * each, and the person (and the new owner) must be inside each one's data scope.
   */
  permissions(tx: Tx, userId: string): Promise<string[]>;
  count(tx: Tx, userId: string, from: IsoDay): Promise<number>;
  sample(tx: Tx, userId: string, from: IsoDay): Promise<{ id: string; label: string }[]>;
  /**
   * Hands over the items (mode REASSIGN → toUserId; UNASSIGN → nobody). `at` = when the change takes effect (local
   * midnight of a past effective day, else now). `reason` = what to write in a history of the work. Returns the number of items moved; what the new person should know
   * (never a refusal) goes to `warnings` of the answer.
   */
  apply(
    tx: Tx,
    ctx: { tenantId: string; actorUserId: string; reason: typeof HANDED_OVER; at: Date; warnings?: MoveWarning[] },
    userId: string,
    mode: Exclude<Mode, 'KEEP'>,
    toUserId: string | null,
    from: IsoDay,
  ): Promise<number>;
}

const PREVIEW = 'employee_move_preview';

@Injectable()
export class TransferService {
  private readonly groups = new Map<string, DependentGroupDef>();

  private workingDays: WorkingDaysProvider | null = null;

  constructor(
    private readonly hierarchy: HierarchyService,
    private readonly employees: EmployeesService,
    private readonly teams: TeamsService,
    private readonly orgSetup: OrgSetupService,
    private readonly scope: ScopeService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly entitlements: EntitlementService,
    @Optional() private readonly lifecycle?: UserLifecycleHooks,
  ) {
    for (const g of BUILT_IN_GROUPS) this.register(g);
  }

  /** Working days by calendar, holidays and leave (P11-C51). */
  useWorkingDays(p: WorkingDaysProvider): void {
    this.workingDays = p;
  }

  /** Adds (or replaces, same key) a dependent group. */
  register(g: DependentGroupDef): void {
    this.groups.set(g.key, g);
  }

  /** Groups whose module is on for the organization (security M3). */
  private async activeGroups(tenantId: string): Promise<DependentGroupDef[]> {
    const modules = new Set(await this.entitlements.enabledModules(tenantId));
    return [...this.groups.values()].filter((g) => !g.module || modules.has(g.module));
  }

  // ───────────────────────────── reads ─────────────────────────────

  dependents(auth: AuthContext, userId: string, from?: IsoDay) {
    return this.hierarchy.run(auth, async (ctx) => {
      await this.person(ctx, userId, PERM.employeeView);
      const day = from ?? ctx.today;
      const groups = [];
      for (const g of await this.activeGroups(auth.tenantId)) {
        groups.push({
          group: g.key,
          count: await g.count(ctx.tx, userId, day),
          modes: g.modes,
          defaultTransferMode: g.defaultTransferMode,
          defaultExitMode: g.defaultExitMode,
          sample: await g.sample(ctx.tx, userId, day),
        });
      }
      const [counts] = await ctx.tx.$queryRaw<{ asApprover: number; asRequester: number }[]>`
        SELECT (SELECT count(DISTINCT sa.step_id)::int FROM approval_step_approvers sa JOIN approval_steps s ON s.id = sa.step_id
                 WHERE sa.user_id = ${userId}::uuid AND sa.status = 'PENDING' AND s.status = 'PENDING') AS "asApprover",
               (SELECT count(*)::int FROM approval_requests r WHERE r.requester_user_id = ${userId}::uuid
                 AND r.status::text = 'PENDING') AS "asRequester"`;
      const terr = await ctx.tx.nodeUserAssignment.count({
        where: {
          userId,
          treeKey: TERRITORY_TREE,
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(day) } }],
        },
      });
      const placements = await ctx.tx.nodeUserAssignment.count({
        where: {
          userId,
          treeKey: { not: TERRITORY_TREE },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(day) } }],
        },
      });
      const teams = await ctx.tx.teamMembership.count({
        where: { userId, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(day) } }] },
      });
      const auto = (group: string, count: number, exit: string) => ({
        group,
        count,
        modes: ['AUTO'],
        defaultTransferMode: 'AUTO',
        defaultExitMode: exit,
        sample: [],
      });
      groups.push(
        auto('approvals_as_approver', counts?.asApprover ?? 0, 'AUTO'),
        auto('approvals_as_requester', counts?.asRequester ?? 0, 'KEEP'),
        auto('territories', terr, 'END'),
        auto('placements', placements, 'END'),
        auto('teams', teams, 'END'),
      );
      return { userId, effectiveFrom: day, groups };
    });
  }

  /** Employee status + transfer history (newest first). */
  history(auth: AuthContext, userId: string) {
    return this.hierarchy.run(auth, async (ctx) => {
      await this.person(ctx, userId, PERM.employeeView);
      const [st, tr] = await Promise.all([
        ctx.tx.employeeStatusHistory.findMany({ where: { userId } }),
        ctx.tx.employeeTransferHistory.findMany({ where: { userId } }),
      ]);
      const actors = await ctx.tx.user.findMany({
        where: { id: { in: [...st, ...tr].map((x) => x.actorUserId).filter((x): x is string => !!x) } },
        select: { id: true, name: true },
      });
      const actor = (id: string | null) => actors.find((a) => a.id === id) ?? null;
      // why somebody was moved or left is a personnel matter (P11-C65): the rule of the tree history
      const held = RequestContext.get()?.scopes;
      const personnel = !!held && [PERM.hierarchyAssign, PERM.employeeEdit].some((k) => held.has(k));
      return [
        ...st.map((s) => ({
          id: s.id,
          type: 'STATUS' as const,
          at: s.createdAt.toISOString(),
          effectiveOn: dateToDay(s.effectiveOn),
          actor: actor(s.actorUserId),
          reason: personnel ? s.reason : null,
          fromStatus: s.fromStatus,
          toStatus: s.toStatus,
          before: null,
          after: null,
          reassignments: null,
        })),
        ...tr.map((t) => ({
          id: t.id,
          type: t.kind as 'TRANSFER' | 'EXIT',
          at: t.createdAt.toISOString(),
          effectiveOn: dateToDay(t.effectiveFrom),
          actor: actor(t.actorUserId),
          reason: personnel ? t.reason : null,
          fromStatus: null,
          toStatus: null,
          before: t.before,
          after: t.after,
          reassignments: t.reassignments,
        })),
      ].sort(
        // newest first; rows of one action share the timestamp — the EXIT / TRANSFER row comes before the STATUS row it
        // caused, then by id (stable order, §11.8)
        (a, b) =>
          a.at < b.at ? 1 : a.at > b.at ? -1 : rank(a.type) - rank(b.type) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    });
  }

  /** Position of a person on a past (or future) day: placements and teams valid that day; manager from the tree. */
  asOf(auth: AuthContext, userId: string, day: IsoDay) {
    return this.hierarchy.run(auth, async (ctx) => {
      await this.person(ctx, userId, PERM.employeeView);
      const tz = ctx.tenant.timezone;
      // P7-B1: roles held at any time that (organization-local) day, from the dated role history
      const roles = await rolesBetween(ctx.tx, userId, startOfDayIn(day, tz), startOfDayIn(addDays(day, 1), tz));
      return {
        userId,
        asOf: day,
        ...(await this.snapshotOn(ctx.tx, userId, day)),
        roles: roles.map((r) => ({
          roleId: r.roleId,
          key: r.key,
          name: r.name,
          validFrom: r.validFrom.toISOString(),
          validTo: r.validTo ? r.validTo.toISOString() : null,
        })),
      };
    });
  }

  /** Dated role grants of a person (P7-B1), newest first. */
  roleHistory(auth: AuthContext, userId: string) {
    return this.hierarchy.run(auth, async (ctx) => {
      await this.person(ctx, userId, PERM.employeeView);
      const rows = await roleHistoryOf(ctx.tx, userId);
      // Security SEC2-L1: who changed the role and the HR free text are for role / employee administrators only
      const held = RequestContext.get()?.scopes;
      const detail = !!held && (held.has(PERM.roleView) || held.has(PERM.employeeEdit));
      const ids = detail
        ? [...new Set(rows.flatMap((r) => [r.actorUserId, r.endedByUserId]).filter((x): x is string => !!x))]
        : [];
      const names = new Map(
        (await ctx.tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((u) => [
          u.id,
          u.name,
        ]),
      );
      const ref = (id: string | null) => (id ? { id, name: names.get(id) ?? '' } : null);
      return rows.map((r) => ({
        id: r.id,
        roleId: r.roleId,
        key: r.key,
        name: r.name,
        validFrom: r.validFrom.toISOString(),
        validTo: r.validTo ? r.validTo.toISOString() : null,
        source: r.source,
        reason: detail ? r.reason : null,
        actor: detail ? ref(r.actorUserId) : null,
        endedSource: r.endedSource,
        endedReason: detail ? r.endedReason : null,
        endedBy: detail ? ref(r.endedByUserId) : null,
      }));
    });
  }

  private async snapshotOn(tx: Tx, userId: string, day: IsoDay) {
    const rows = await tx.$queryRaw<
      { tree_key: string; node_id: string; code: string; name: string; is_primary: boolean }[]
    >`
      SELECT a.tree_key, a.node_id::text, n.code, n.name, a.is_primary FROM node_user_assignments a
        JOIN hierarchy_nodes n ON n.id = a.node_id
       WHERE a.user_id = ${userId}::uuid AND ${validOn('a', day)} ORDER BY a.is_primary DESC, n.code`;
    const rep = rows.find((r) => r.tree_key === REPORTING_TREE && r.is_primary);
    const [mgr] = rep
      ? await tx.$queryRaw<{ user_id: string }[]>`
          SELECT m.user_id::text FROM hierarchy_closure hc
            JOIN node_user_assignments m ON m.node_id = hc.ancestor_id AND m.tree_key = ${REPORTING_TREE} AND m.is_primary
           WHERE hc.descendant_id = ${rep.node_id}::uuid AND hc.depth >= 1 AND m.user_id <> ${userId}::uuid
             AND ${validOn('m', day)}
           ORDER BY hc.depth, m.effective_from, m.user_id LIMIT 1`
      : [];
    const tm = await tx.teamMembership.findFirst({
      where: {
        userId,
        isPrimary: true,
        effectiveFrom: { lte: dayToDate(day) },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(day) } }],
      },
    });
    const team = tm ? await tx.team.findUnique({ where: { id: tm.teamId }, select: { id: true, name: true } }) : null;
    return {
      reporting: rep ? { nodeId: rep.node_id, code: rep.code, name: rep.name } : null,
      territories: rows
        .filter((r) => r.tree_key === TERRITORY_TREE)
        .map((r) => ({ nodeId: r.node_id, code: r.code, name: r.name, isPrimary: r.is_primary })),
      team,
      managerUserId: mgr?.user_id ?? null,
    };
  }

  private async snapshot(tx: Tx, userId: string, day: IsoDay) {
    const s = await this.snapshotOn(tx, userId, day);
    const u = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { status: true } });
    const cal = await tx.employeeCalendar.findFirst({
      where: {
        userId,
        effectiveFrom: { lte: dayToDate(day) },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(day) } }],
      },
    });
    return {
      status: u.status as string,
      reporting: s.reporting,
      territories: s.territories,
      team: s.team,
      calendarId: cal?.calendarId ?? null,
    };
  }

  private async person(ctx: Ctx, userId: string, key: string) {
    const user = await ctx.tx.user.findUnique({ where: { id: userId } });
    if (!user) throw new AppError('NOT_FOUND', 'Employee not found');
    await this.scope.assertVisible(ctx.tx, this.scope.visible(ctx.auth, key), userId, 'Employee');
    return user;
  }

  // ───────────────────────────── reassignments ─────────────────────────────

  private async plan(ctx: Ctx, userId: string, rs: In<typeof Reassignment>[], move: Move, held: ReadonlySet<string>) {
    const issues = [];
    const out: { def: DependentGroupDef; mode: Mode; toUserId: string | null; count: number }[] = [];
    const warnings: MoveWarning[] = [];
    const seen = new Set<string>();
    const active = await this.activeGroups(ctx.auth.tenantId);
    for (const [i, r] of rs.entries()) {
      const def = active.find((g) => g.key === r.group);
      if (!def) {
        issues.push({ path: `reassignments.${i}.group`, code: 'UNKNOWN_GROUP' });
        continue;
      }
      if (seen.has(r.group)) issues.push({ path: `reassignments.${i}.group`, code: 'DUPLICATE' });
      seen.add(r.group);
      if (!def.modes.includes(r.mode))
        issues.push({ path: `reassignments.${i}.mode`, code: 'MODE_NOT_ALLOWED', params: { modes: def.modes } });
      if (r.mode === 'REASSIGN' && !r.toUserId) issues.push({ path: `reassignments.${i}.toUserId`, code: 'REQUIRED' });
      if (r.toUserId === userId) issues.push({ path: `reassignments.${i}.toUserId`, code: 'SAME_PERSON' });
    }
    if (issues.length) throw invalid('Invalid reassignments', issues);
    for (const def of active) {
      const r = rs.find((x) => x.group === def.key);
      let mode = r?.mode ?? (move.kind === 'TRANSFER' ? def.defaultTransferMode : def.defaultExitMode);
      const count = await def.count(ctx.tx, userId, move.from);
      if (mode !== 'KEEP' && count > 0) {
        // Security M3: moving another module's items needs that module's permission(s) + scope over the person
        const need = await def.permissions(ctx.tx, userId);
        const missing = need.find((k) => !held.has(k));
        if (missing && !r) {
          // a default hand-over the actor may not do: the work stays with the person (visible as a warning)
          warnings.push({ code: 'NO_PERMISSION_TO_MOVE', params: { group: def.key, permission: missing, count } });
          mode = 'KEEP';
        } else if (missing)
          throw new AppError('FORBIDDEN', 'You do not have access to this function', {
            permission: missing,
            group: def.key,
          });
        else
          for (const k of need)
            if (!(await this.scope.isVisible(ctx.tx, this.scope.visible(ctx.auth, k), userId)))
              throw new AppError('FORBIDDEN', 'Some of this work is outside your data scope', {
                permission: k,
                group: def.key,
                reason: 'ITEMS_OUT_OF_SCOPE',
              });
        // Review M5: undated items cannot change hands on a future day
        if (mode !== 'KEEP' && move.from > ctx.today && !def.datedHandover)
          throw invalid('This work changes hands at once; a future effective date is not possible for it', [
            { path: 'reassignments', code: 'FUTURE_HANDOVER_NOT_SUPPORTED', params: { group: def.key } },
          ]);
      }
      const toUserId = mode === 'REASSIGN' ? (r?.toUserId ?? null) : null;
      if (mode === 'REASSIGN' && !toUserId)
        throw invalid('Choose who takes over', [
          { path: 'reassignments', code: 'REASSIGNMENT_REQUIRED', params: { group: def.key } },
        ]);
      if (toUserId) {
        const to = await ctx.tx.user.findUnique({ where: { id: toUserId }, select: { status: true } });
        if (!to)
          throw invalid('Unknown person', [{ path: 'reassignments', code: 'NOT_FOUND', params: { group: def.key } }]);
        if (to.status !== 'ACTIVE')
          throw invalid('Only active people can take over work', [
            { path: 'reassignments', code: 'NOT_ACTIVE', params: { group: def.key } },
          ]);
        await this.scope.assertVisible(ctx.tx, this.scope.visible(ctx.auth, PERM.employeeEdit), toUserId, 'Employee');
        for (const k of await def.permissions(ctx.tx, userId))
          await this.scope.assertVisible(ctx.tx, this.scope.visible(ctx.auth, k), toUserId, 'Employee');
      }
      out.push({ def, mode, toUserId, count });
    }
    return { groups: out, warnings };
  }

  private async reassign(
    ctx: Ctx,
    userId: string,
    plan: Awaited<ReturnType<TransferService['plan']>>['groups'],
    move: Move,
    warnings: MoveWarning[],
  ) {
    const done = [];
    // a past effective day takes effect at its local midnight (assignment history, review M5); otherwise now
    const at = move.from < ctx.today ? startOfDayIn(move.from, ctx.tenant.timezone) : new Date();
    for (const p of plan) {
      const count =
        p.mode === 'KEEP' || p.count === 0
          ? 0
          : await p.def.apply(
              ctx.tx,
              // the typed reason is a personnel matter: the histories of the work get a neutral code (P11-C65)
              { tenantId: ctx.auth.tenantId, actorUserId: ctx.auth.userId, reason: HANDED_OVER, at, warnings },
              userId,
              p.mode,
              p.toUserId,
              move.from,
            );
      done.push({ group: p.def.key, mode: p.mode, toUserId: p.toUserId, count: p.mode === 'KEEP' ? p.count : count });
    }
    return done;
  }

  /** Moves that wait for approval and would bring work to this person: once they have left, nobody can approve them. */
  private async waitingMoves(tx: Tx, userId: string): Promise<MoveWarning[]> {
    const rows = await tx.$queryRaw<{ requestId: string; date: string | null; fromUserId: string }[]>`
      SELECT approval_request_id::text AS "requestId", pending_action ->> 'date' AS date, user_id::text AS "fromUserId"
        FROM exception_events WHERE status = 'OPEN' AND approval_request_id IS NOT NULL
         AND pending_action ->> 'userId' = ${userId} AND user_id <> ${userId}::uuid
      UNION ALL
      SELECT pending_request_id::text, pending_action ->> 'date', new_user_id::text
        FROM carry_forward_records WHERE closed_at IS NULL AND pending_request_id IS NOT NULL
         AND pending_action ->> 'userId' = ${userId}
       ORDER BY 2, 1`;
    return rows.length
      ? [{ code: 'MOVES_WAITING_FOR_PERSON', params: { count: rows.length, moves: rows.slice(0, 20) } }]
      : [];
  }

  private async pendingSteps(tx: Tx, userId: string): Promise<number> {
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(DISTINCT sa.step_id)::int AS n FROM approval_step_approvers sa
       WHERE sa.user_id = ${userId}::uuid AND sa.status = 'PENDING'`;
    return r?.n ?? 0;
  }

  /** Runs `fn`; in preview mode inside a SAVEPOINT that is rolled back (the result is exactly what commit would do). */
  private async dryRun<T>(ctx: Ctx, preview: boolean, fn: () => Promise<T>): Promise<T> {
    if (!preview) return fn();
    await ctx.tx.$executeRawUnsafe(`SAVEPOINT ${PREVIEW}`);
    try {
      return await fn();
    } finally {
      await ctx.tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${PREVIEW}`);
    }
  }

  // ───────────────────────────── transfer ─────────────────────────────

  /**
   * Transfer wizard (preview / commit): new reporting position, territories, team and calendar from `effectiveFrom`,
   * open work handed over per group, pending approval steps re-routed (Phase 6 path), one history row. One transaction.
   */
  transfer(
    auth: AuthContext,
    userId: string,
    input: In<typeof EmployeeTransferRequest>,
    held: ReadonlySet<string>,
    preview: boolean,
  ) {
    if ((input.reporting || input.territories) && !held.has(PERM.hierarchyAssign))
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.hierarchyAssign });
    if (input.calendarId !== undefined && !held.has(PERM.calendarManage))
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.calendarManage });
    return this.hierarchy.run(
      auth,
      async (ctx) => {
        const { tx } = ctx;
        await this.hierarchy.lock(ctx);
        const user = await this.person(ctx, userId, PERM.employeeTransfer);
        if (user.status !== 'ACTIVE')
          throw new AppError('INVALID_TRANSITION', 'Only active people can be transferred', { from: user.status });
        const from = input.effectiveFrom ?? ctx.today;
        // Review M16: any back-dated move (team, calendar, hand-overs too — not only placements) needs the permission
        if (from < ctx.today) this.hierarchy.assertBackdate(ctx, from, 'effectiveFrom');
        if (
          !input.reporting &&
          !input.territories &&
          input.teamId === undefined &&
          input.calendarId === undefined &&
          !input.reassignments.some((r) => r.mode !== 'KEEP')
        )
          throw invalid('Nothing to change', [{ path: 'reassignments', code: 'NO_CHANGE' }]);
        const move: Move = { kind: 'TRANSFER', from };
        const { groups: plan, warnings: planWarnings } = await this.plan(ctx, userId, input.reassignments, move, held);
        return this.dryRun(ctx, preview, async () => {
          const before = await this.snapshot(tx, userId, from < ctx.today ? from : ctx.today);
          const mgrBefore = (await this.snapshotOn(tx, userId, from < ctx.today ? from : ctx.today)).managerUserId;
          const stepsBefore = await this.pendingSteps(tx, userId);
          const contact = await this.contact(ctx, userId);
          const warnings: MoveWarning[] = [...planWarnings, ...contactWarnings(contact, ctx.tenant.timezone)];
          if (input.reporting) {
            const open = await tx.nodeUserAssignment.findFirst({
              where: { userId, treeKey: REPORTING_TREE, isPrimary: true, effectiveTo: null },
            });
            if (open?.nodeId === input.reporting.toNodeId) warnings.push({ code: 'SAME_REPORTING_NODE', params: {} });
            else if (open)
              await this.hierarchy.transferIn(ctx, userId, {
                treeKey: REPORTING_TREE,
                toNodeId: input.reporting.toNodeId,
                effectiveFrom: from,
                ...(input.reporting.roleId !== undefined ? { roleId: input.reporting.roleId } : {}),
                reason: input.reason,
              });
            else
              await this.hierarchy.assignIn(ctx, {
                nodeId: input.reporting.toNodeId,
                userId,
                roleId: input.reporting.roleId ?? null,
                isPrimary: true,
                effectiveFrom: from,
                reason: input.reason,
              });
          }
          if (input.territories)
            await this.employees.setTerritoriesIn(ctx, userId, input.territories, from, input.reason, false);
          if (input.teamId !== undefined) {
            const today = from < ctx.today ? ctx.today : from;
            if (input.teamId) {
              const t = await tx.team.findFirst({ where: { id: input.teamId, deletedAt: null, active: true } });
              if (!t) throw invalid('Unknown team', [{ path: 'teamId', code: 'NOT_FOUND' }]);
              await this.teams.applyMembers(tx, auth, input.teamId, [{ userId, isPrimary: true }], [], today);
            } else {
              const cur = await tx.teamMembership.findMany({
                where: { userId, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(today) } }] },
              });
              for (const teamId of new Set(cur.map((c) => c.teamId)))
                await this.teams.applyMembers(tx, auth, teamId, [], [userId], today);
            }
          }
          if (input.calendarId !== undefined)
            await this.orgSetup.setEmployeeCalendarIn(
              tx,
              auth,
              userId,
              input.calendarId,
              from < ctx.today ? ctx.today : from,
              input.reason,
              ctx.today,
            );
          const reassignments = await this.reassign(ctx, userId, plan, move, warnings);
          // Approvals: a reporting / territory move already re-routed through the hierarchy hook; make sure (idempotent).
          if (!input.reporting && !input.territories)
            await this.lifecycle?.emit(tx, { tenantId: auth.tenantId, userIds: [userId], change: 'TRANSFERRED' });
          const after = await this.snapshot(tx, userId, from);
          const stepsAfter = await this.pendingSteps(tx, userId);
          const hist = await tx.employeeTransferHistory.create({
            data: {
              tenantId: auth.tenantId,
              userId,
              kind: 'TRANSFER',
              effectiveFrom: dayToDate(from),
              before: before,
              after: after,
              reassignments: reassignments,
              reason: input.reason,
              actorUserId: auth.userId,
            },
          });
          await this.audit.record(tx, {
            tenantId: auth.tenantId,
            actorUserId: auth.userId,
            action: 'employee.transferred',
            entity: 'user',
            entityId: userId,
            before,
            after,
            reason: input.reason,
            metadata: { effectiveFrom: from, reassignments, sensitive: true },
          });
          await this.outbox.enqueue(tx, {
            tenantId: auth.tenantId,
            aggregateType: 'user',
            aggregateId: userId,
            eventType: 'employee.transferred',
            // review L5: managers before and after (both team lists change; push hint team.changed)
            payload: {
              userId,
              effectiveFrom: from,
              reassignments,
              managerUserIds: [
                ...new Set(
                  [mgrBefore, (await this.snapshotOn(tx, userId, from)).managerUserId].filter((x): x is string => !!x),
                ),
              ],
            },
          });
          // I.8 ASSIGNMENT_NEW (P9-B2): the person hears about their new place (territory / team), named
          const terr = after.territories.find((t) => t.isPrimary) ?? after.territories[0];
          const place = terr
            ? { kind: 'TERRITORY', name: terr.name }
            : after.team
              ? { kind: 'TEAM', name: after.team.name }
              : after.reporting
                ? { kind: 'TERRITORY', name: after.reporting.name }
                : null;
          if (userId !== auth.userId && place?.name)
            await this.outbox.enqueue(tx, {
              tenantId: auth.tenantId,
              aggregateType: 'user',
              aggregateId: userId,
              eventType: 'notification.requested',
              payload: {
                templateKey: 'assignment.new',
                recipients: [userId],
                data: { ...place, count: 1, from },
              },
            });
          return {
            userId,
            kind: 'TRANSFER' as const,
            preview,
            effectiveFrom: from,
            before,
            after,
            reassignments,
            approvalsRerouted: Math.max(0, stepsBefore - stepsAfter),
            revokedSessions: 0,
            revokedDevices: 0,
            warnings,
            contact: { ...contact, unsentAfter: unsentAfter(after.status) },
            historyId: preview ? null : hist.id,
          };
        });
      },
      120_000,
    );
  }

  private contact(ctx: Ctx, userId: string, lastDay?: IsoDay) {
    return phoneContact(ctx.tx, {
      tenantId: ctx.auth.tenantId,
      userId,
      today: ctx.today,
      ...(lastDay ? { lastDay } : {}),
      workingDays: this.workingDays,
    });
  }

  // ───────────────────────────── deactivate / exit ─────────────────────────────

  /**
   * Deactivate / exit wizard (preview / commit). DEACTIVATE: INACTIVE, sessions revoked, placements kept. EXIT: EXITED,
   * every placement, territory and team membership ends on the last working day, sessions and (by default) devices
   * revoked. Both: open work handed over per group, pending approval steps re-routed, status + exit history rows.
   */
  exit(
    auth: AuthContext,
    userId: string,
    input: In<typeof EmployeeExitRequest>,
    held: ReadonlySet<string>,
    preview: boolean,
  ) {
    if (input.kind === 'EXIT' && !held.has(PERM.hierarchyAssign))
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.hierarchyAssign });
    const revokeDevices = input.revokeDevices ?? input.kind === 'EXIT';
    if (revokeDevices && !held.has(PERM.deviceRevoke))
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.deviceRevoke });
    return this.hierarchy.run(
      auth,
      async (ctx) => {
        const { tx } = ctx;
        await this.hierarchy.lock(ctx);
        const user = await this.person(ctx, userId, PERM.employeeDeactivate);
        if (userId === auth.userId)
          throw new AppError('INVALID_TRANSITION', 'You cannot deactivate yourself', { reason: 'SELF' });
        const to = input.kind === 'EXIT' ? 'EXITED' : 'INACTIVE';
        const allowed =
          input.kind === 'EXIT' ? ['ACTIVE', 'INACTIVE', 'LOCKED', 'SUSPENDED'] : ['ACTIVE', 'LOCKED', 'SUSPENDED'];
        if (!allowed.includes(user.status))
          throw new AppError('INVALID_TRANSITION', `A ${user.status} person cannot be set to ${to}`, {
            from: user.status,
            to,
          });
        const last = input.lastWorkingDay ?? ctx.today;
        if (last > ctx.today)
          throw invalid('The last working day is today or earlier', [{ path: 'lastWorkingDay', code: 'IN_FUTURE' }]);
        // Review M16: a past last working day ends work retroactively — back-date permission
        if (last < ctx.today) this.hierarchy.assertBackdate(ctx, last, 'lastWorkingDay');
        if (input.exitReasonCode) {
          const ok = await tx.masterValue.findFirst({
            where: {
              code: input.exitReasonCode,
              active: true,
              deletedAt: null,
              list: { key: 'exit_reason', deletedAt: null },
            },
            select: { id: true },
          });
          if (!ok)
            throw invalid('Unknown exit reason', [
              { path: 'exitReasonCode', code: 'NOT_IN_LIST', params: { list: 'exit_reason' } },
            ]);
        }
        const from = addDays(last, 1);
        const move: Move = { kind: input.kind, from: from > ctx.today ? ctx.today : from };
        const { groups: plan, warnings: planWarnings } = await this.plan(ctx, userId, input.reassignments, move, held);
        return this.dryRun(ctx, preview, async () => {
          const before = await this.snapshot(tx, userId, ctx.today);
          const stepsBefore = await this.pendingSteps(tx, userId);
          const contact = await this.contact(ctx, userId, input.lastWorkingDay);
          const warnings: MoveWarning[] = [...planWarnings, ...contactWarnings(contact, ctx.tenant.timezone)];
          for (const p of plan)
            if (p.mode === 'KEEP' && p.count > 0)
              warnings.push({ code: 'WORK_LEFT_WITH_PERSON', params: { group: p.def.key, count: p.count } });
          warnings.push(...(await this.waitingMoves(tx, userId)));
          const reassignments = await this.reassign(ctx, userId, plan, move, warnings);
          if (input.kind === 'EXIT') {
            // every placement (all trees) ends on the last working day; future rows are cancelled
            const open = await tx.nodeUserAssignment.findMany({
              where: { userId, OR: [{ effectiveTo: null }, { effectiveTo: { gt: dayToDate(last) } }] },
              orderBy: { isPrimary: 'asc' },
            });
            for (const a of open) {
              // closed rows never change: a dated end already planned after `last` is ended by the nightly job
              // (EXITED placements), cancelled rows stay as they are
              if (a.effectiveTo) {
                warnings.push({
                  code: 'DATED_END_KEPT',
                  params: { assignmentId: a.id, effectiveTo: dateToDay(a.effectiveTo) },
                });
                continue;
              }
              const start = dateToDay(a.effectiveFrom);
              const end = start > last ? addDays(start, -1) : last;
              await this.hierarchy.endAssignmentIn(ctx, a.id, {
                version: a.version,
                effectiveTo: end,
                reason: input.reason,
              });
            }
            const ms = await tx.teamMembership.findMany({
              where: { userId, OR: [{ effectiveTo: null }, { effectiveTo: { gt: dayToDate(last) } }] },
            });
            for (const teamId of new Set(ms.map((m) => m.teamId)))
              await this.teams.applyMembers(tx, auth, teamId, [], [userId], from);
          }
          await keepRoleManagers(tx, auth.userId, () =>
            tx.user.update({ where: { id: userId }, data: { status: to, version: { increment: 1 } } }),
          );
          // P7-B1: every role grant ends with the last working day (the dated history; user_roles stay). After the
          // status change: the database function closes periods of EXITED people only (SEC2-L2).
          if (input.kind === 'EXIT')
            await endRoleGrants(tx, userId, startOfDayIn(addDays(last, 1), ctx.tenant.timezone), {
              actorUserId: auth.userId,
              reason: input.reason,
            });
          await tx.employeeStatusHistory.create({
            data: {
              tenantId: auth.tenantId,
              userId,
              fromStatus: user.status,
              toStatus: to,
              effectiveOn: dayToDate(last),
              reason: input.exitReasonCode ? `${input.exitReasonCode}: ${input.reason}` : input.reason,
              actorUserId: auth.userId,
            },
          });
          await this.authz.bump(tx, auth.tenantId);
          await this.lifecycle?.emit(tx, { tenantId: auth.tenantId, userIds: [userId], change: 'DEACTIVATED' });
          const now = new Date();
          const sessions = await tx.session.findMany({ where: { userId, revokedAt: null }, select: { id: true } });
          const ids = sessions.map((s) => s.id);
          if (ids.length) {
            await tx.session.updateMany({
              where: { id: { in: ids } },
              data: { revokedAt: now, revokeReason: revokeDevices ? DEVICE_REVOKED_REASON : USER_DEACTIVATED_REASON },
            });
            await tx.refreshToken.updateMany({
              where: { sessionId: { in: ids }, revokedAt: null },
              data: { revokedAt: now },
            });
          }
          let revokedDevices = 0;
          if (revokeDevices) {
            const r = await tx.device.updateMany({
              where: { userId, status: { not: 'REVOKED' } },
              data: {
                status: 'REVOKED',
                revokedAt: now,
                revokedBy: auth.userId,
                revokeReason: USER_DEACTIVATED_REASON,
                wipeRequested: input.wipe,
              },
            });
            revokedDevices = r.count;
          }
          const after = await this.snapshot(tx, userId, from);
          const stepsAfter = await this.pendingSteps(tx, userId);
          const hist = await tx.employeeTransferHistory.create({
            data: {
              tenantId: auth.tenantId,
              userId,
              kind: 'EXIT',
              effectiveFrom: dayToDate(last),
              before: before,
              after: {
                ...after,
                kind: input.kind,
                exitReasonCode: input.exitReasonCode ?? null,
              },
              reassignments: reassignments,
              reason: input.reason,
              actorUserId: auth.userId,
            },
          });
          await this.audit.record(tx, {
            tenantId: auth.tenantId,
            actorUserId: auth.userId,
            action: input.kind === 'EXIT' ? 'employee.exited' : 'user.deactivated',
            entity: 'user',
            entityId: userId,
            before,
            after,
            reason: input.reason,
            metadata: {
              lastWorkingDay: last,
              reassignments,
              revokedSessions: ids.length,
              revokedDevices,
              sensitive: true,
            },
          });
          await this.outbox.enqueue(tx, {
            tenantId: auth.tenantId,
            aggregateType: 'user',
            aggregateId: userId,
            eventType: input.kind === 'EXIT' ? 'employee.exited' : 'user.updated',
            payload: { userId, status: to, lastWorkingDay: last, wipe: input.wipe && revokeDevices },
          });
          return {
            userId,
            kind: input.kind,
            preview,
            effectiveFrom: last,
            before,
            after,
            reassignments,
            approvalsRerouted: Math.max(0, stepsBefore - stepsAfter),
            revokedSessions: ids.length,
            revokedDevices,
            warnings,
            contact: { ...contact, unsentAfter: unsentAfter(after.status) },
            historyId: preview ? null : hist.id,
          };
        });
      },
      120_000,
    );
  }
}

// ───────────────────────────── built-in dependent groups ─────────────────────────────

const touch = (actor: string) => Prisma.sql`version = version + 1, updated_by = ${actor}::uuid, updated_at = now()`;

export const CUSTOMERS_GROUP: DependentGroupDef = {
  key: 'customers',
  modes: ['KEEP', 'REASSIGN', 'UNASSIGN'],
  defaultTransferMode: 'KEEP',
  defaultExitMode: 'UNASSIGN',
  module: 'customers',
  permissions: () => Promise.resolve([PERM.customerReassign]),
  count: async (tx, userId) => tx.customer.count({ where: { assignedUserId: userId, deletedAt: null } }),
  sample: async (tx, userId) =>
    (
      await tx.customer.findMany({
        where: { assignedUserId: userId, deletedAt: null },
        orderBy: { name: 'asc' },
        take: 5,
        select: { id: true, name: true, code: true },
      })
    ).map((c) => ({ id: c.id, label: c.code ? `${c.code} ${c.name}` : c.name })),
  apply: (tx, ctx, userId, _mode, toUserId) =>
    tx.$executeRaw`UPDATE customers SET assigned_user_id = ${toUserId}::uuid, ${touch(ctx.actorUserId)}
                    WHERE assigned_user_id = ${userId}::uuid AND deleted_at IS NULL`,
};

/**
 * Codes of the OPEN-category states of the published visit workflow (review H4: data, never a literal 'PLANNED' — a
 * renamed or second open state is handed over too). No published workflow → no open visits.
 */
async function openVisitStates(tx: Tx): Promise<string[]> {
  const wf = await loadPublishedWorkflow(tx, 'visit');
  return (wf?.definition.states ?? []).filter((s) => s.category === 'OPEN').map((s) => s.code);
}

export const VISITS_GROUP: DependentGroupDef = {
  key: 'visits',
  modes: ['KEEP', 'REASSIGN'],
  defaultTransferMode: 'KEEP',
  defaultExitMode: 'KEEP',
  module: 'visits',
  datedHandover: true,
  permissions: () => Promise.resolve([PERM.planReassign]),
  count: async (tx, userId, from) =>
    tx.visit.count({
      where: {
        userId,
        deletedAt: null,
        status: { in: await openVisitStates(tx) },
        plannedDate: { gte: dayToDate(from) },
      },
    }),
  sample: async (tx, userId, from) =>
    (
      await tx.visit.findMany({
        where: {
          userId,
          deletedAt: null,
          status: { in: await openVisitStates(tx) },
          plannedDate: { gte: dayToDate(from) },
        },
        orderBy: [{ plannedDate: 'asc' }, { sequence: 'asc' }],
        take: 5,
        select: { id: true, plannedDate: true, customer: { select: { name: true } } },
      })
    ).map((v) => ({ id: v.id, label: `${dateToDay(v.plannedDate)} ${v.customer.name}` })),
  apply: async (tx, ctx, userId, _mode, toUserId, from) => {
    const open = await openVisitStates(tx);
    if (!open.length) return 0;
    // review M12: plan items stay in step with their moved visits — the work now belongs to the new person, so the
    // old person's planned items (weekly + daily copies) of those visits end as REASSIGNED (history kept)
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      WITH moved AS (
        UPDATE visits SET user_id = ${toUserId}::uuid, ${touch(ctx.actorUserId)}
         WHERE user_id = ${userId}::uuid AND deleted_at IS NULL AND status IN (${Prisma.join(open)})
           AND planned_date >= ${dayToDate(from)}
        RETURNING id, version, planned_date, plan_item_id),
      -- P11-C49: the moment the visit left its first person, with the visit as that person's phone knows it
      trail AS (
        INSERT INTO visit_events (tenant_id, visit_id, kind, at, actor_user_id, source, data)
        SELECT ${ctx.tenantId}::uuid, m.id, 'HANDED_OVER', ${new Date()}::timestamptz, ${ctx.actorUserId}::uuid, 'WEB',
               jsonb_build_object('fromUserId', ${userId}::uuid, 'toUserId', ${toUserId}::uuid, 'version', m.version - 1,
                                  'plannedDate', m.planned_date, 'planItemId', m.plan_item_id)
          FROM moved m),
      items AS (
        UPDATE plan_items i SET state = 'REASSIGNED', version = i.version + 1, updated_at = now()
         WHERE i.deleted_at IS NULL AND i.state IN ('PLANNED', 'PENDING')
           AND (i.visit_id IN (SELECT id FROM moved)
                OR i.id IN (SELECT d.source_item_id FROM plan_items d WHERE d.visit_id IN (SELECT id FROM moved))
                -- the weekly item can carry the visit itself: a daily copy not published yet is the same work
                OR i.source_item_id IN (SELECT w.id FROM plan_items w WHERE w.visit_id IN (SELECT id FROM moved)))
        RETURNING i.id)
      SELECT (SELECT count(*) FROM moved)::int AS n, (SELECT count(*) FROM items)::int AS i`;
    return r?.n ?? 0;
  },
};

const RECORDS_GROUP: DependentGroupDef = {
  key: 'records',
  modes: ['KEEP', 'REASSIGN', 'UNASSIGN'],
  defaultTransferMode: 'KEEP',
  defaultExitMode: 'KEEP',
  // entity.<key>.update of every entity the person owns records of
  permissions: async (tx, userId) =>
    (
      await tx.entityRecord.findMany({
        where: { ownerUserId: userId, deletedAt: null },
        distinct: ['entityKey'],
        select: { entityKey: true },
      })
    ).map((r) => entityPermissionKey(r.entityKey, 'update')),
  count: (tx, userId) => tx.entityRecord.count({ where: { ownerUserId: userId, deletedAt: null } }),
  sample: async (tx, userId) =>
    (
      await tx.entityRecord.findMany({
        where: { ownerUserId: userId, deletedAt: null },
        orderBy: { updatedAt: 'desc' },
        take: 5,
        select: { id: true, title: true, entityKey: true },
      })
    ).map((r) => ({ id: r.id, label: `${r.entityKey}: ${r.title || r.id}` })),
  apply: (tx, ctx, userId, _mode, toUserId) =>
    tx.$executeRaw`UPDATE entity_records SET owner_user_id = ${toUserId}::uuid, ${touch(ctx.actorUserId)}
                    WHERE owner_user_id = ${userId}::uuid AND deleted_at IS NULL`,
};

const BUILT_IN_GROUPS = [CUSTOMERS_GROUP, VISITS_GROUP, RECORDS_GROUP];
