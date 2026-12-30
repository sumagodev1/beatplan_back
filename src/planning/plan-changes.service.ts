import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { dateToDay } from '../common/dates.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import type {
  PlanLoadWarning,
  PlanChangeCancelRequest,
  PlanChangeDecisionRequest,
  PlanChangeRequestCreate,
  PlanChangeRequestsQuery,
} from '../contracts/planning.js';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { Prisma, type ApprovalRequest, type PlanChangeRequest } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { type Authz, type PlanCtx, PlanStore, type PlanWithPeriod, versionConflict } from './plan-store.js';
import { periodLabel, planDisplayTitle, type PeriodKind } from './period-math.js';
import { PLAN_CHANGE_DISPLAY } from './planning-defaults.js';
import { PlansService, workHandedOver } from './plans.service.js';

type In<T extends z.ZodType> = z.output<T>;
type Diff = {
  add: Record<string, unknown>[];
  remove: string[];
  update: { id: string; patch: Record<string, unknown> }[];
};
const crNotFound = () => new AppError('NOT_FOUND', 'Change request not found');

/**
 * Plan change requests (PHASE8_CONTRACT §2 / §11.1): a locked plan (approved, published, past the lock time) changes
 * only through a request = diff (add / remove / update items) + reason → approval (engine rule on `plan_change`,
 * action `request`; without a rule a holder of plan.change.approve decides) → applied as a new plan version.
 * Applied at once when the owner's policy `planning.reapproveOnEdit` is false, or for a same-day change of a daily plan
 * when the organization setting `planning.sameDayChange` is ALLOWED; refused when it is BLOCKED.
 */
@Injectable()
export class PlanChangesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PlanStore,
    private readonly plans: PlansService,
    private readonly approvals: ApprovalsService,
  ) {}

  onModuleInit(): void {
    this.approvals.registerCore('plan_change', {
      decided: (tx, req, outcome, actor, comment) => this.engineDecided(tx, req, outcome, actor, comment),
      display: PLAN_CHANGE_DISPLAY,
    });
    this.plans.changeRows = (tx, f) => this.rowsOf(tx, f);
  }

  /**
   * Approval snapshot of a change request (§11.9): owner name + one line per change (customer, from / to day), at most
   * 50 lines (`lineCount` = all of them).
   */
  private async snapshotLines(
    tx: Tx,
    ownerUserId: string | null,
    input: {
      add: { customerId?: string | null; date?: string | null }[];
      remove: string[];
      update: { id: string; patch: { date?: string | null } }[];
    },
  ) {
    const items = await tx.planItem.findMany({
      where: { id: { in: [...input.remove, ...input.update.map((u) => u.id)] } },
      select: { id: true, customerId: true, date: true },
    });
    const im = new Map(items.map((i) => [i.id, i]));
    const custIds = [...input.add.map((a) => a.customerId), ...items.map((i) => i.customerId)].filter(
      (x): x is string => !!x,
    );
    const cust = await tx.customer.findMany({
      where: { id: { in: [...new Set(custIds)] } },
      select: { id: true, name: true, code: true },
    });
    const cm = new Map(cust.map((x) => [x.id, x]));
    const line = (
      action: string,
      customerId: string | null | undefined,
      fromDate: string | null,
      toDate: string | null,
    ) => ({
      action,
      customerName: customerId ? (cm.get(customerId)?.name ?? null) : null,
      customerCode: customerId ? (cm.get(customerId)?.code ?? null) : null,
      fromDate,
      toDate,
    });
    const lines = [
      ...input.add.map((a) => line('ADD', a.customerId, null, a.date ?? null)),
      ...input.remove.map((id) => {
        const i = im.get(id);
        return line('REMOVE', i?.customerId, i?.date ? dateToDay(i.date) : null, null);
      }),
      ...input.update.map((u) => {
        const i = im.get(u.id);
        const from = i?.date ? dateToDay(i.date) : null;
        return line('UPDATE', i?.customerId, from, u.patch.date ?? from);
      }),
    ];
    const owner = ownerUserId ? await tx.user.findUnique({ where: { id: ownerUserId }, select: { name: true } }) : null;
    return { ownerName: owner?.name ?? null, lines: lines.slice(0, 50), lineCount: lines.length };
  }

  // ───────────────────────────── reads ─────────────────────────────

  private async rowsOf(tx: Tx, f: { planId?: string; planIds?: string[]; ids?: string[] }) {
    const rows = await tx.planChangeRequest.findMany({
      where: {
        ...(f.planId ? { planId: f.planId } : {}),
        ...(f.planIds ? { planId: { in: f.planIds } } : {}),
        ...(f.ids ? { id: { in: f.ids } } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return this.views(tx, rows);
  }

  private async views(tx: Tx, rows: PlanChangeRequest[]) {
    if (!rows.length) return [];
    const plans = await tx.plan.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.planId))] } } });
    const pm = new Map(plans.map((p) => [p.id, p]));
    const userIds = [
      ...new Set(rows.flatMap((r) => [r.requestedBy, pm.get(r.planId)?.ownerUserId]).filter((x): x is string => !!x)),
    ];
    const users = await tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
    const name = new Map(users.map((u) => [u.id, u.name]));
    return rows.map((r) => {
      const p = pm.get(r.planId);
      const d = (r.diff ?? {}) as Partial<Diff>;
      return {
        id: r.id,
        planId: r.planId,
        planKind: (p?.kind ?? 'WEEK') as 'MONTH' | 'WEEK' | 'DAY',
        planTitle: p?.title ?? '',
        ownerUserId: p?.ownerUserId ?? null,
        ownerName: p?.ownerUserId ? (name.get(p.ownerUserId) ?? null) : null,
        status: r.status as 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED',
        reason: r.reason,
        diff: { add: d.add ?? [], remove: d.remove ?? [], update: d.update ?? [] },
        requestedBy: r.requestedBy,
        requestedByName: name.get(r.requestedBy) ?? null,
        approvalRequestId: r.approvalRequestId,
        decidedBy: r.decidedBy,
        decidedAt: r.decidedAt?.toISOString() ?? null,
        decisionComment: r.decisionComment,
        planVersion: r.planVersion,
        appliedVersion: r.appliedVersion,
        version: r.version,
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  async list(auth: AuthContext, q: In<typeof PlanChangeRequestsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.planView, PERM.planChangeApprove, PERM.planChangeRequest]);
      const conds: Prisma.Sql[] = [
        Prisma.sql`p.deleted_at IS NULL`,
        Prisma.sql`(${this.store.planSql(c)} OR r.requested_by = ${c.actorId}::uuid)`,
      ];
      if (q.status) conds.push(Prisma.sql`r.status = ${q.status}`);
      if (q.planId) conds.push(Prisma.sql`r.plan_id = ${q.planId}::uuid`);
      const where = Prisma.join(conds, ' AND ');
      const [count] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM plan_change_requests r JOIN plans p ON p.id = r.plan_id WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id::text FROM plan_change_requests r JOIN plans p ON p.id = r.plan_id WHERE ${where}
         ORDER BY r.created_at DESC, r.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      return { items: await this.rowsOf(tx, { ids: ids.map((r) => r.id) }), total: Number(count?.n ?? 0) };
    });
  }

  // ───────────────────────────── create ─────────────────────────────

  async create(
    auth: AuthContext,
    authz: Authz,
    planId: string,
    input: In<typeof PlanChangeRequestCreate>,
    opts: { mobile?: boolean } = {},
  ) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(
          tx,
          auth,
          opts.mobile ? [PERM.planView, PERM.planChangeRequest] : PERM.planChangeRequest,
        );
        const plan = await this.store.load(tx, c, planId, true);
        if (opts.mobile) {
          // field users: only their own plan, and only when the organization allows it
          if (plan.ownerUserId !== c.actorId) throw new AppError('NOT_FOUND', 'Plan not found');
          const pol = await this.store.policyOf(tx, c.tenantId, c.actorId);
          if (!pol.fieldCanProposeChanges)
            throw new AppError('FORBIDDEN', 'Your organization does not allow plan change proposals', {
              reason: 'POLICY_FIELD_CHANGES_OFF',
              policy: 'planning.fieldCanProposeChanges',
            });
        }
        if (plan.version !== input.version) throw versionConflict(plan.version);
        const { spec } = await this.store.spec(tx, c.tenantId, plan.workflowVersion);
        const lock = this.store.lockState(c, plan, spec);
        if (lock.editable)
          throw new AppError('CONFLICT', 'This plan is still a draft: edit it directly', { reason: 'PLAN_EDITABLE' });
        if (['COMPLETED', 'CANCELLED', 'PERIOD_ENDED'].includes(lock.reason ?? ''))
          throw new AppError('CONFLICT', 'This plan can no longer change', {
            reason: 'PLAN_CLOSED',
            lockedReason: lock.reason,
          });
        if (!input.add.length && !input.remove.length && !input.update.length)
          throw invalid('The change is empty', [{ path: 'add', code: 'EMPTY_CHANGE' }]);
        const sameDay = plan.kind === 'DAY' && dateToDay(plan.period.startDate) === c.today;
        const sameDayRule = c.settings.planning.sameDayChange ?? 'APPROVAL';
        if (sameDay && sameDayRule === 'BLOCKED')
          throw new AppError('CONFLICT', 'Same-day changes are not allowed in your organization', {
            reason: 'SAME_DAY_CHANGE_BLOCKED',
          });
        const pending = await tx.planChangeRequest.findFirst({
          where: { planId, status: 'PENDING' },
          select: { id: true },
        });
        if (pending)
          throw new AppError('CONFLICT', 'A change request of this plan is waiting', {
            reason: 'CHANGE_PENDING',
            changeRequestId: pending.id,
          });
        await this.validate(tx, c, plan, input);
        let cr = await tx.planChangeRequest.create({
          data: {
            tenantId: c.tenantId,
            planId,
            diff: { add: input.add, remove: input.remove, update: input.update },
            reason: input.reason,
            requestedBy: c.actorId,
            planVersion: plan.version,
          },
        });
        await this.store.trail(tx, c.actorId, plan, 'CHANGE_REQUESTED', input.reason, null, { changeRequestId: cr.id });
        const pol = await this.store.policyOf(tx, c.tenantId, plan.ownerUserId);
        if (!pol.reapproveOnEdit || (sameDay && sameDayRule === 'ALLOWED')) {
          cr = await this.apply(tx, c, cr, c.actorId, 'AUTO_APPLIED');
        } else {
          const ownerName = plan.ownerUserId
            ? ((await tx.user.findUnique({ where: { id: plan.ownerUserId }, select: { name: true } }))?.name ?? null)
            : null;
          const req = await this.approvals.requestCore(tx, {
            auth: c.auth,
            entityKey: 'plan_change',
            record: {
              id: cr.id,
              version: 0,
              // human title (simulator B2): owner + period label
              title: planDisplayTitle(
                ownerName ?? (plan.title || null),
                plan.kind as PeriodKind,
                dateToDay(plan.period.startDate),
              ),
              stateKey: 'PENDING',
              data: {
                planId,
                planKind: plan.kind,
                periodStart: dateToDay(plan.period.startDate),
                periodEnd: dateToDay(plan.period.endDate),
                periodLabel: periodLabel(plan.kind as PeriodKind, dateToDay(plan.period.startDate)),
                added: input.add.length,
                removed: input.remove.length,
                updated: input.update.length,
                reason: input.reason,
                ...(await this.snapshotLines(tx, plan.ownerUserId, input)),
              },
              ownerUserId: plan.ownerUserId,
              nodeId: plan.nodeId,
              entityVersion: 0,
            },
            workflowKey: 'plan',
            workflowVersion: plan.workflowVersion,
            // the change request's own states (PLAN_CHANGE_DISPLAY), not the plan's
            transition: { from: 'PENDING', to: 'APPROVED', action: 'request', labels: {} },
            comment: input.reason,
          });
          if (req)
            cr = await tx.planChangeRequest.update({
              where: { id: cr.id },
              data: { approvalRequestId: req.requestId },
            });
        }
        return (await this.views(tx, [cr]))[0]!;
      },
      { timeoutMs: 60_000 },
    );
  }

  /** Diff checks before it is stored: items exist, new / changed items valid, nothing on a past day. */
  private async validate(tx: Tx, c: PlanCtx, plan: PlanWithPeriod, input: In<typeof PlanChangeRequestCreate>) {
    const ids = [...input.remove, ...input.update.map((u) => u.id)];
    const rows = ids.length
      ? await tx.planItem.findMany({ where: { id: { in: ids }, planId: plan.id, deletedAt: null } })
      : [];
    const have = new Map(rows.map((r) => [r.id, r]));
    const issues: FieldIssue[] = [];
    input.remove.forEach((id, i) => {
      const r = have.get(id);
      if (!r) issues.push({ path: `remove.${i}`, code: 'NOT_FOUND' });
      else if (r.date && dateToDay(r.date) < c.today) issues.push({ path: `remove.${i}`, code: 'PAST_DAY' });
      else if (r.visitId && r.state === 'EXECUTED') issues.push({ path: `remove.${i}`, code: 'ITEM_EXECUTED' });
    });
    input.update.forEach((u, i) => {
      const r = have.get(u.id);
      if (!r) issues.push({ path: `update.${i}.id`, code: 'NOT_FOUND' });
      else if (r.date && dateToDay(r.date) < c.today) issues.push({ path: `update.${i}.id`, code: 'PAST_DAY' });
    });
    input.add.forEach((a, i) => {
      if (a.date && a.date < c.today) issues.push({ path: `add.${i}.date`, code: 'PAST_DAY' });
    });
    input.update.forEach((u, i) => {
      if (u.patch.date && u.patch.date < c.today) issues.push({ path: `update.${i}.patch.date`, code: 'PAST_DAY' });
    });
    if (issues.length) throw invalid('The change is invalid', issues);
    const gone = rows.filter((r) => r.state === 'REASSIGNED');
    if (gone.length) throw workHandedOver(gone.map((r) => r.id));
    await this.plans.checkItems(
      tx,
      c,
      plan,
      input.add.map((a, i) => ({ input: a, path: `add.${i}` })),
      { skipLoad: true },
    );
  }

  /** Applies the diff as a new plan version (load rules re-checked; a broken diff → 409 PLAN_CHANGED). */
  private async apply(
    tx: Tx,
    c: PlanCtx,
    cr: PlanChangeRequest,
    decidedBy: string | null,
    comment: string | null,
  ): Promise<PlanChangeRequest> {
    await tx.$queryRaw`SELECT id FROM plans WHERE id = ${cr.planId}::uuid FOR UPDATE`;
    const plan = (await this.plans.withPeriods(tx, [cr.planId]))[0]!;
    const d = cr.diff as unknown as Diff;
    let warnings: PlanLoadWarning[] = [];
    try {
      const before = await this.plans.loadOf(tx, plan);
      if (d.remove.length) await this.plans.removeItemsIn(tx, c, plan, d.remove);
      if (d.update.length) await this.plans.updateItemsIn(tx, c, plan, d.update, before);
      if (d.add.length)
        await this.plans.addItemsIn(
          tx,
          c,
          plan,
          (d.add as never[]).map((a: Record<string, unknown>) => ({ itemType: 'VISIT', ...a })) as never,
          'MANUAL',
          // who asked for the visit placed it, not who approved it (P11-C50)
          { skipCheck: true, createdBy: cr.requestedBy },
        );
      if (plan.kind !== 'MONTH') await this.plans.checkLoad(tx, c, plan, before);
      // SEC8-M2: added work of a submitted / approved week still fits the approved commitments of its month(s)
      if (plan.kind === 'WEEK' && (plan.submittedAt || plan.approvedAt))
        warnings = await this.plans.checkWithinCommitments(tx, plan, [cr.requestedBy], before);
    } catch (e) {
      if (e instanceof AppError && (e.code === 'VALIDATION_FAILED' || e.code === 'CONFLICT'))
        throw new AppError('CONFLICT', 'The plan changed since the request; it cannot be applied as is', {
          reason: 'PLAN_CHANGED',
          cause: e.code,
          details: e.details,
        });
      throw e;
    }
    const saved = await this.store.bump(tx, plan, plan.version, { updatedBy: decidedBy });
    const withPeriod = { ...saved, period: plan.period };
    await this.store.trail(tx, decidedBy, saved, 'CHANGE_APPLIED', cr.reason, null, {
      changeRequestId: cr.id,
      ...(warnings.length ? { warnings } : {}),
    });
    await this.plans.notify(tx, c, withPeriod, 'change_applied');
    return tx.planChangeRequest.update({
      where: { id: cr.id },
      data: {
        status: 'APPROVED',
        decidedBy,
        decidedAt: new Date(),
        decisionComment: comment,
        appliedVersion: saved.version,
        version: { increment: 1 },
        updatedAt: new Date(),
      },
    });
  }

  // ───────────────────────────── decisions ─────────────────────────────

  async decide(auth: AuthContext, id: string, input: In<typeof PlanChangeDecisionRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planChangeApprove);
        const cr = await this.loadCr(tx, c, id);
        if (cr.status !== 'PENDING')
          throw new AppError('CONFLICT', 'This request was already decided', {
            reason: 'ALREADY_DECIDED',
            status: cr.status,
          });
        if (cr.version !== input.version) throw versionConflict(cr.version, 'change request');
        if (cr.approvalRequestId)
          throw new AppError('CONFLICT', 'This change waits in the approvals inbox', {
            reason: 'APPROVAL_PENDING',
            approvalRequestId: cr.approvalRequestId,
          });
        const target = (await this.plans.withPeriods(tx, [cr.planId]))[0];
        if (cr.requestedBy === c.actorId || (target && (await this.plans.isOwnPlan(tx, c, target))))
          throw new AppError('FORBIDDEN', 'You cannot decide your own request', { reason: 'SELF_APPROVAL_FORBIDDEN' });
        if (input.decision === 'REJECT' && !input.comment)
          throw invalid('Add a reason', [{ path: 'comment', code: 'REQUIRED' }]);
        const out =
          input.decision === 'APPROVE'
            ? await this.apply(tx, c, cr, c.actorId, input.comment ?? null)
            : await this.close(tx, cr, 'REJECTED', c.actorId, input.comment ?? null);
        return (await this.views(tx, [out]))[0]!;
      },
      { timeoutMs: 60_000 },
    );
  }

  async cancel(auth: AuthContext, id: string, input: In<typeof PlanChangeCancelRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.planChangeRequest, PERM.planView]);
      const cr = await this.loadCr(tx, c, id);
      if (cr.requestedBy !== c.actorId)
        throw new AppError('FORBIDDEN', 'Only the requester can cancel', { reason: 'NOT_REQUESTER' });
      if (cr.status !== 'PENDING')
        throw new AppError('CONFLICT', 'This request was already decided', {
          reason: 'ALREADY_DECIDED',
          status: cr.status,
        });
      if (cr.version !== input.version) throw versionConflict(cr.version, 'change request');
      if (cr.approvalRequestId)
        await this.approvals.cancelCore(tx, cr.approvalRequestId, c.actorId, input.comment ?? null);
      const out = await this.close(tx, cr, 'CANCELLED', c.actorId, input.comment ?? null);
      return (await this.views(tx, [out]))[0]!;
    });
  }

  private async loadCr(tx: Tx, c: PlanCtx, id: string): Promise<PlanChangeRequest> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id::text FROM plan_change_requests r JOIN plans p ON p.id = r.plan_id
       WHERE r.id = ${id}::uuid AND p.deleted_at IS NULL
         AND (${this.store.planSql(c)} OR r.requested_by = ${c.actorId}::uuid)
       FOR UPDATE OF r`;
    if (!rows.length) throw crNotFound();
    return tx.planChangeRequest.findUniqueOrThrow({ where: { id } });
  }

  private async close(
    tx: Tx,
    cr: PlanChangeRequest,
    status: 'REJECTED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ) {
    const plan = await tx.plan.findUniqueOrThrow({ where: { id: cr.planId } });
    const out = await tx.planChangeRequest.update({
      where: { id: cr.id },
      data: {
        status,
        decidedBy: actor,
        decidedAt: new Date(),
        decisionComment: comment,
        version: { increment: 1 },
        updatedAt: new Date(),
      },
    });
    await this.store.trail(tx, actor, plan, `CHANGE_${status}`, comment, null, { changeRequestId: cr.id });
    return out;
  }

  private async engineDecided(
    tx: Tx,
    req: ApprovalRequest,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<void> {
    const cr = await tx.planChangeRequest.findFirst({
      where: { id: req.recordId, approvalRequestId: req.id, status: 'PENDING' },
    });
    if (!cr) return;
    const c = await this.plans.systemCtx(tx, cr.tenantId, actor ?? req.requesterUserId);
    if (outcome === 'APPROVED') await this.apply(tx, c, cr, actor, comment);
    else await this.close(tx, cr, outcome === 'CANCELLED' ? 'CANCELLED' : 'REJECTED', actor, comment);
  }
}
