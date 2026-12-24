import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { addDays, dateToDay, type IsoDay } from '../common/dates.js';
import type { z } from 'zod';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import type { MobileDayPlanCreateRequest } from '../contracts/planning.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { PlanningMaintenanceJob, STEP_ORDER } from './planning-job.js';
import { type Authz, type PlanCtx, type PlanWithPeriod, PlanStore } from './plan-store.js';
import { isOwnPlanRow, LIVE_ITEM_STATES, PLAN_ORIGIN_OWN, PlansService } from './plans.service.js';

/** Plan `p` is a weekly plan without a live item that is not approved: it holds no work and blocks nothing. */
const EMPTY_WEEK_SQL = Prisma.sql`(p.kind = 'WEEK' AND p.approved_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM plan_items ei WHERE ei.plan_id = p.id AND ei.deleted_at IS NULL AND ei.state = ANY(${LIVE_ITEM_STATES}::text[])))`;

type In<T extends z.ZodType> = z.output<T>;

/**
 * Reasons the system gives when it cancels an own daily plan (trail comment of the `cancel`, comment of a cancelled
 * approval request, `reason` of the `plan.cancelled` notification) — PHASE10_CONTRACT §11.9.7.
 */
export const OWN_PLAN_CANCEL_REASONS = {
  /** an approved weekly plan of the owner covers the day: the week is the commitment */
  weekCovers: 'WEEK_PLAN_COVERS',
  /** the day is no longer a working day for the owner (leave, absence, holiday, weekly off) */
  nonWorkingDay: 'NON_WORKING_DAY',
  /** none of its customers can be visited by the owner any more (reassigned, inactive) */
  noValidItems: 'NO_VALID_ITEMS',
  /** its day passed before it went into force */
  dayPassed: 'DAY_PASSED',
} as const;
/** Trail comment of the publish of an own plan whose unavailable customers were left out (§11.9.7). */
export const ITEMS_LEFT_OUT = 'ITEMS_LEFT_OUT';

/**
 * Phase 10 (PHASE10_CONTRACT §11.9.1, §11.9.7, J.3-12): a person creates their OWN daily plan on the phone
 * (plan.own.create) — `plans.origin = OWN`. Online and idempotent (Idempotency-Key + one live daily plan per person and
 * day). Rules, checked at create, again at submit, and again when the approved plan goes into force:
 * - a weekly plan of mine covering the day → 409 WEEK_PLAN_COVERS (create / submit: any live week; in force: an approved
 *   week wins — the own plan is cancelled with that reason);
 * - a live daily plan for the day → 409 DUPLICATE PLAN_EXISTS (createIn);
 * - a past day → 400 date PAST_PERIOD; today after the organization's lock time → 409 PLAN_LOCKED / LOCK_TIME;
 * - not a working day for me (leave, absence, holiday, weekly off) → 400 date NON_WORKING_DAY;
 * - items: the plan rules of createIn; customers only mine (assigned to me or on my beat that day) and active.
 * An own plan is in force (published, visits) only after its approval; it is never published by the manager's daily
 * publish while unapproved. One owner's week / day creation, own submit and approvals run under one owner lock.
 */
@Injectable()
export class OwnDayPlansService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlansService,
    private readonly store: PlanStore,
    private readonly generation: PlanGenerationService,
    private readonly job: PlanningMaintenanceJob,
  ) {}

  onModuleInit(): void {
    this.job.addStep({
      key: 'ownPlanExpiry',
      order: STEP_ORDER.ownPlanExpiry,
      modules: ['beat_planning'],
      run: () => Promise.resolve({}),
      runAlone: (tenantId, day) => this.expire(tenantId, day),
    });
    this.plans.setOwnSubmitCheck((tx, c, plan) => this.checkAtSubmit(tx, c, plan));
    this.plans.onState(async (tx, _c, plan, action) => {
      if (action !== 'approve' || !plan.ownerUserId) return;
      if (plan.kind === 'WEEK') await this.yieldToWeek(tx, plan);
      else if (plan.kind === 'DAY' && isOwnPlanRow(plan)) await this.putInForce(tx, plan);
    });
    this.generation.beforeDaily((tx, tenantId, day, ownerIds) => this.yieldToRunningWeeks(tx, tenantId, day, ownerIds));
  }

  // ───────────────────────────── create ─────────────────────────────

  async create(auth: AuthContext, authz: Authz, input: In<typeof MobileDayPlanCreateRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planOwnCreate);
        const me = auth.userId;
        const date = input.date;
        // SEC10-2 L3: a past day is a past day (not "locked today")
        if (date < c.today) throw invalid('The period has ended', [{ path: 'date', code: 'PAST_PERIOD' }]);
        this.plans.assertNotTimeLocked(c, {
          kind: 'DAY',
          period: { startDate: new Date(`${date}T00:00:00Z`), endDate: new Date(`${date}T00:00:00Z`) },
        });
        await this.store.lockOwner(tx, c.tenantId, me);
        await this.refuseWhenWeekCovers(tx, me, date);
        await this.refuseWhenOff(tx, c.tenantId, me, date);
        let plan = await this.plans.createIn(
          tx,
          c,
          {
            kind: 'DAY',
            date,
            ownerUserId: me,
            title: input.title,
            notes: input.notes,
            items: input.items.map((it) => ({ ...it, date: it.date ?? date })),
          },
          { origin: PLAN_ORIGIN_OWN },
        );
        if (input.submit) plan = await this.plans.transitionIn(tx, c, authz, plan, 'submit', null, { trusted: true });
        return this.plans.detailOf(tx, c, authz, plan);
      },
      { timeoutMs: 60_000 },
    );
  }

  /**
   * Simulator part 2: where "Plan my day" may start — the first day from today (tomorrow once today's lock time has
   * passed) up to the planning horizon that is a working day for me and has no live weekly or daily plan of mine. The
   * same rules as create (except the customers); two queries plus one calendar read.
   */
  async startDay(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planOwnCreate);
      const lockTime = c.settings.planning.lockTime ?? '09:00';
      const at = (d: IsoDay) => new Date(`${d}T00:00:00Z`);
      let todayLocked = false;
      try {
        this.plans.assertNotTimeLocked(c, { kind: 'DAY', period: { startDate: at(c.today), endDate: at(c.today) } });
      } catch {
        todayLocked = true;
      }
      const horizonEnd = addDays(c.today, Number(c.settings.planning.daysAhead ?? 7));
      const from = todayLocked ? addDays(c.today, 1) : c.today;
      let firstDay: IsoDay | null = null;
      if (from <= horizonEnd) {
        const taken = await tx.$queryRaw<{ s: Date; e: Date }[]>`
          SELECT pp.start_date AS s, pp.end_date AS e FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
           WHERE p.owner_user_id = ${auth.userId}::uuid AND p.kind IN ('WEEK', 'DAY') AND p.deleted_at IS NULL AND p.live
             AND NOT ${EMPTY_WEEK_SQL}
             AND pp.end_date >= ${from}::date AND pp.start_date <= ${horizonEnd}::date`;
        const cal = await this.generation.calendarOf(tx, c.tenantId, auth.userId, from, horizonEnd);
        const off = new Set(cal.nonWorking.map((n) => n.date));
        for (let d = from; d <= horizonEnd; d = addDays(d, 1)) {
          if (off.has(d) || taken.some((t) => dateToDay(t.s) <= d && dateToDay(t.e) >= d)) continue;
          firstDay = d;
          break;
        }
      }
      return { firstDay, lockTime, todayLocked, horizonEnd };
    });
  }

  // ───────────────────────────── rules ─────────────────────────────

  /**
   * A live weekly plan of the owner covering `date` (`approvedOnly`: approved / running ones only). An empty week that
   * is not approved does not count: it cannot be submitted, so it must not stop the employee's own plans.
   */
  private async coveringWeek(tx: Tx, ownerId: string, date: IsoDay, approvedOnly: boolean): Promise<string | null> {
    const [w] = await tx.$queryRaw<{ id: string }[]>`
      SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
       WHERE p.owner_user_id = ${ownerId}::uuid AND p.kind = 'WEEK' AND p.deleted_at IS NULL AND p.live
         AND NOT ${EMPTY_WEEK_SQL}
         ${approvedOnly ? Prisma.sql`AND p.approved_at IS NOT NULL` : Prisma.empty}
         AND pp.start_date <= ${date}::date AND pp.end_date >= ${date}::date
       ORDER BY p.created_at DESC LIMIT 1`;
    return w?.id ?? null;
  }

  private async refuseWhenWeekCovers(tx: Tx, ownerId: string, date: IsoDay): Promise<void> {
    const week = await this.coveringWeek(tx, ownerId, date, false);
    if (week)
      throw new AppError('CONFLICT', 'Your weekly plan covers this day. Propose a change to it instead.', {
        reason: OWN_PLAN_CANCEL_REASONS.weekCovers,
        weekPlanId: week,
      });
  }

  private async offDay(tx: Tx, tenantId: string, ownerId: string, date: IsoDay): Promise<string | null> {
    const cal = await this.generation.calendarOf(tx, tenantId, ownerId, date, date);
    return cal.nonWorking.find((n) => n.date === date)?.reason ?? null;
  }

  private async refuseWhenOff(tx: Tx, tenantId: string, ownerId: string, date: IsoDay): Promise<void> {
    const reason = await this.offDay(tx, tenantId, ownerId, date);
    if (reason)
      throw invalid('This is not a working day for you', [
        { path: 'date', code: 'NON_WORKING_DAY', params: { reason } },
      ]);
  }

  /**
   * Live items of an own plan whose customer is no longer mine or no longer active: issues with path
   * `items.<itemId>.customerId` (NOT_FOUND | INACTIVE).
   */
  private async itemIssues(tx: Tx, c: PlanCtx, plan: PlanWithPeriod): Promise<FieldIssue[]> {
    const items = await tx.planItem.findMany({
      where: { planId: plan.id, deletedAt: null, state: { in: LIVE_ITEM_STATES }, customerId: { not: null } },
      select: { id: true, customerId: true, date: true },
    });
    const day = dateToDay(plan.period.startDate);
    return this.plans.reachIssues(
      tx,
      c,
      plan.ownerUserId,
      items.map((i) => ({
        input: { customerId: i.customerId },
        path: `items.${i.id}`,
        date: i.date ? dateToDay(i.date) : day,
      })),
      { ownOnly: true },
    );
  }

  /** SEC10-2 H1 / M4: submit of an own plan — every create rule again (the world may have changed since the draft). */
  private async checkAtSubmit(tx: Tx, c: PlanCtx, plan: PlanWithPeriod): Promise<void> {
    const owner = plan.ownerUserId!;
    const date = dateToDay(plan.period.startDate);
    await this.store.lockOwner(tx, c.tenantId, owner);
    await this.refuseWhenWeekCovers(tx, owner, date);
    await this.refuseWhenOff(tx, c.tenantId, owner, date);
    const issues = await this.itemIssues(tx, c, plan);
    if (issues.length) throw invalid('Some plan items are invalid', issues);
  }

  // ───────────────────────────── in force / give way ─────────────────────────────

  /**
   * An own daily plan was approved (inbox, or at once): its rules are checked again, then it is published (visits)
   * while its day has not passed. An approved week covering the day / a day that is no longer a working day / no
   * customer left → cancelled by the system with that reason; customers no longer available are left out (state
   * CANCELLED, publish comment ITEMS_LEFT_OUT).
   */
  private async putInForce(tx: Tx, approved: PlanWithPeriod): Promise<void> {
    const owner = approved.ownerUserId!;
    const date = dateToDay(approved.period.startDate);
    await this.store.lockOwner(tx, approved.tenantId, owner);
    const c = await this.plans.systemCtx(tx, approved.tenantId, null);
    if (date < c.today) return; // the expiry step cancels it (DAY_PASSED)
    let plan: PlanWithPeriod = {
      ...(await tx.plan.findUniqueOrThrow({ where: { id: approved.id } })),
      period: approved.period,
    };
    let reason: string | null = null;
    let comment: string | null = null;
    if (await this.coveringWeek(tx, owner, date, true)) reason = OWN_PLAN_CANCEL_REASONS.weekCovers;
    else if (await this.offDay(tx, plan.tenantId, owner, date)) reason = OWN_PLAN_CANCEL_REASONS.nonWorkingDay;
    else {
      const gone = [...new Set((await this.itemIssues(tx, c, plan)).map((i) => i.path.split('.')[1]!))];
      if (gone.length) {
        await tx.planItem.updateMany({
          where: { id: { in: gone }, planId: plan.id, state: 'PLANNED' },
          data: { state: 'CANCELLED', version: { increment: 1 }, updatedAt: new Date() },
        });
        comment = ITEMS_LEFT_OUT;
        const left = await tx.planItem.count({
          where: { planId: plan.id, deletedAt: null, state: { in: LIVE_ITEM_STATES } },
        });
        if (!left) reason = OWN_PLAN_CANCEL_REASONS.noValidItems;
      }
    }
    if (reason) {
      await this.cancelBySystem(tx, c, plan, reason);
      return;
    }
    const { spec } = await this.store.spec(tx, plan.tenantId, plan.workflowVersion);
    if (!spec.transitions.some((t) => t.from === plan.status && t.action === 'publish')) return;
    plan = { ...(await tx.plan.findUniqueOrThrow({ where: { id: plan.id } })), period: plan.period };
    await this.plans.transitionIn(tx, c, null, plan, 'publish', comment);
  }

  /** SEC10-2 H1: a weekly plan was approved — the owner's own daily plans of its days that are not in force give way. */
  private async yieldToWeek(tx: Tx, week: PlanWithPeriod): Promise<void> {
    const owner = week.ownerUserId!;
    const find = () => tx.$queryRaw<{ id: string }[]>`
      SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
       WHERE p.owner_user_id = ${owner}::uuid AND p.kind = 'DAY' AND p.origin = ${PLAN_ORIGIN_OWN} AND p.live
         AND p.deleted_at IS NULL AND p.published_at IS NULL
         AND pp.start_date BETWEEN ${dateToDay(week.period.startDate)}::date AND ${dateToDay(week.period.endDate)}::date
       ORDER BY p.id`;
    // security audit 3 R1: one lock order everywhere — the plans' requests and plans first (the approval engine's
    // order, as an own plan's approval holds them), then the owner lock; then read again (new plans need the owner lock)
    await this.lockPlans(tx, week.tenantId, await find());
    await this.store.lockOwner(tx, week.tenantId, owner);
    await this.cancelAll(tx, week.tenantId, await find(), OWN_PLAN_CANCEL_REASONS.weekCovers);
  }

  /** R1: request + plan locks (plan-store `load` order) of `rows`, sorted by id, before any owner lock. */
  private async lockPlans(tx: Tx, tenantId: string, rows: { id: string }[]): Promise<void> {
    if (!rows.length) return;
    const c = await this.plans.systemCtx(tx, tenantId, null);
    for (const id of [...new Set(rows.map((r) => r.id))].sort()) await this.store.load(tx, c, id, true);
  }

  /**
   * SEC10-2 H1 (daily generation of `day`): own daily plans of that day not in force, whose owner has an approved /
   * running weekly plan covering it, give way so the week's daily plan is created.
   */
  private async yieldToRunningWeeks(tx: Tx, tenantId: string, day: IsoDay, ownerIds: string[] | null): Promise<void> {
    const find = () => tx.$queryRaw<{ id: string; owner: string }[]>`
      SELECT p.id::text, p.owner_user_id::text AS owner FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
       WHERE p.tenant_id = ${tenantId}::uuid AND p.kind = 'DAY' AND p.origin = ${PLAN_ORIGIN_OWN} AND p.live
         AND p.deleted_at IS NULL AND p.published_at IS NULL AND pp.kind = 'DAY' AND pp.start_date = ${day}::date
         ${ownerIds ? Prisma.sql`AND p.owner_user_id = ANY(${ownerIds}::uuid[])` : Prisma.empty}
         AND EXISTS (SELECT 1 FROM plans w JOIN planning_periods wp ON wp.id = w.period_id
                      WHERE w.owner_user_id = p.owner_user_id AND w.kind = 'WEEK' AND w.deleted_at IS NULL AND w.live
                        AND w.approved_at IS NOT NULL AND wp.start_date <= ${day}::date AND wp.end_date >= ${day}::date)
       ORDER BY p.id`;
    // security audit 3 R1: plans (with their requests) first, then the owners (sorted), then read again
    const first = await find();
    await this.lockPlans(tx, tenantId, first);
    for (const owner of [...new Set(first.map((r) => r.owner))].sort()) await this.store.lockOwner(tx, tenantId, owner);
    await this.cancelAll(tx, tenantId, await find(), OWN_PLAN_CANCEL_REASONS.weekCovers);
  }

  private async cancelAll(tx: Tx, tenantId: string, rows: { id: string }[], reason: string): Promise<void> {
    if (!rows.length) return;
    const c = await this.plans.systemCtx(tx, tenantId, null);
    for (const r of rows) {
      const plan = await this.store.load(tx, c, r.id, true);
      if (!plan.live || plan.publishedAt) continue;
      await this.cancelBySystem(tx, c, plan, reason);
    }
  }

  /**
   * Cancels an own plan by the system (workflow `cancel` of the plan's own workflow version, reason as comment; a
   * waiting approval request is cancelled with it and its requester told — `approval.decided`). The owner hears
   * `plan.cancelled` unless that request already told them. Returns false when the workflow does not allow it now.
   */
  private async cancelBySystem(tx: Tx, c: PlanCtx, plan: PlanWithPeriod, reason: string): Promise<boolean> {
    const { spec } = await this.store.spec(tx, plan.tenantId, plan.workflowVersion);
    const t = spec.transitions.find((x) => x.from === plan.status && x.action === 'cancel');
    if (!t || !this.plans.guardPasses(t, plan, c.today)) {
      logger.warn(
        { tenantId: plan.tenantId, planId: plan.id, status: plan.status, reason },
        'own plan not cancellable',
      );
      return false;
    }
    const hadRequest = !!plan.approvalRequestId;
    await this.plans.transitionIn(tx, c, null, plan, 'cancel', reason);
    if (!hadRequest)
      await this.store.outbox.enqueue(tx, {
        tenantId: plan.tenantId,
        aggregateType: 'plan',
        aggregateId: plan.id,
        eventType: 'notification.requested',
        payload: {
          templateKey: 'plan.cancelled',
          recipients: [plan.ownerUserId!],
          data: { planId: plan.id, date: dateToDay(plan.period.startDate), reason },
        },
      });
    return true;
  }

  // ───────────────────────────── expiry ─────────────────────────────

  /**
   * Phase 10 (§11.9.6, SEC10-2 M5 / L9): planning job step `ownPlanExpiry` — an own daily plan whose day has passed and
   * that never went into force (OPEN / IN_PROGRESS category of its own workflow version, no `publishedAt`) is cancelled
   * by the system with reason DAY_PASSED. One transaction per plan; a plan whose workflow does not allow `cancel` now
   * is skipped (counted), a failure is logged and counted, and neither stops the others (keyset pages, no cap).
   */
  async expire(tenantId: string, day: IsoDay): Promise<Record<string, number>> {
    const out = { ownPlansExpired: 0, ownPlansExpirySkipped: 0, ownPlansExpiryFailed: 0 };
    let after = '';
    for (;;) {
      const page = await this.prisma.withTenant(
        tenantId,
        (tx) =>
          tx.$queryRaw<{ id: string }[]>`
          SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
           WHERE p.kind = 'DAY' AND p.origin = ${PLAN_ORIGIN_OWN} AND p.deleted_at IS NULL AND p.published_at IS NULL
             AND pp.start_date < ${day}::date AND p.id::text > ${after}
             AND EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                          WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND s ->> 'code' = p.status
                            AND s ->> 'category' IN ('OPEN', 'IN_PROGRESS'))
           ORDER BY p.id::text LIMIT 500`,
      );
      for (const { id } of page) {
        try {
          const done = await this.prisma.withTenant(tenantId, async (tx) => {
            const c = await this.plans.systemCtx(tx, tenantId, null);
            const plan = await this.store.load(tx, c, id, true);
            if (plan.publishedAt || !isOwnPlanRow(plan) || dateToDay(plan.period.startDate) >= day) return false;
            return this.cancelBySystem(tx, c, plan, OWN_PLAN_CANCEL_REASONS.dayPassed);
          });
          if (done) out.ownPlansExpired++;
          else out.ownPlansExpirySkipped++;
        } catch (err) {
          out.ownPlansExpiryFailed++;
          logger.error({ err, tenantId, planId: id }, 'own plan expiry failed');
        }
      }
      if (page.length < 500) break;
      after = page[page.length - 1]!.id;
    }
    return out;
  }
}
