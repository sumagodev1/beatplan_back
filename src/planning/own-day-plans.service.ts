import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { IsoDay } from '../common/dates.js';
import type { z } from 'zod';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import type { MobileDayPlanCreateRequest } from '../contracts/planning.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { PlanningMaintenanceJob, STEP_ORDER } from './planning-job.js';
import { type Authz, PlanStore } from './plan-store.js';
import { PlansService } from './plans.service.js';

type In<T extends z.ZodType> = z.output<T>;

/**
 * Phase 10 (PHASE10_CONTRACT §11.9.1, J.3-12): a person creates their OWN daily plan on the phone (plan.own.create).
 * Online and idempotent (Idempotency-Key + one live daily plan per person and day). Rules:
 * - a weekly plan of mine covering the day → 409 WEEK_PLAN_COVERS (the week is the commitment: change request);
 * - a live daily plan for the day → 409 DUPLICATE PLAN_EXISTS (createIn);
 * - today after the organization's lock time → 409 PLAN_LOCKED / LOCK_TIME;
 * - not a working day for me (leave, absence, holiday, weekly off) → 400 date NON_WORKING_DAY;
 * - items: the plan rules of createIn (customers mine and active, masters, capacity, duplicates, horizon).
 * `submit` runs the workflow's submit in the same transaction; approval routing is the existing one, and an approved
 * daily plan is published at once (PlanGenerationService).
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
      run: async (tx, tenantId, day) => ({ ownPlansExpired: await this.expire(tx, tenantId, day) }),
    });
  }

  /**
   * Phase 10 (§11.9.6): an own daily plan whose day has passed and that never went into force (draft, waiting for
   * approval, approved late) is cancelled by the system with reason DAY_PASSED — through the workflow's `cancel`
   * transition, which also cancels a waiting approval request. No visits are created for a past day.
   */
  async expire(tx: Tx, tenantId: string, day: IsoDay): Promise<number> {
    const { spec } = await this.store.spec(tx, tenantId);
    const open = spec.states.filter((s) => s.category === 'OPEN' || s.category === 'IN_PROGRESS').map((s) => s.code);
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
       WHERE p.kind = 'DAY' AND p.deleted_at IS NULL AND p.published_at IS NULL
         AND p.owner_user_id IS NOT NULL AND p.created_by = p.owner_user_id
         AND p.status = ANY(${open}::text[]) AND pp.start_date < ${day}::date
       ORDER BY pp.start_date, p.id LIMIT 500`;
    if (!rows.length) return 0;
    const c = await this.plans.systemCtx(tx, tenantId, null);
    let n = 0;
    for (const plan of await this.plans.withPeriods(
      tx,
      rows.map((r) => r.id),
    )) {
      const { spec: ps } = await this.store.spec(tx, tenantId, plan.workflowVersion);
      if (!ps.transitions.some((t) => t.from === plan.status && t.action === 'cancel')) continue;
      await this.plans.transitionIn(tx, c, null, plan, 'cancel', 'DAY_PASSED');
      n++;
    }
    return n;
  }

  async create(auth: AuthContext, authz: Authz, input: In<typeof MobileDayPlanCreateRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planOwnCreate);
        const me = auth.userId;
        const date = input.date;
        this.plans.assertNotTimeLocked(c, {
          kind: 'DAY',
          period: { startDate: new Date(`${date}T00:00:00Z`), endDate: new Date(`${date}T00:00:00Z`) },
        });
        const { spec } = await this.store.spec(tx, c.tenantId);
        const cancelled = spec.states.filter((s) => s.category === 'CANCELLED').map((s) => s.code);
        const [week] = await tx.$queryRaw<{ id: string }[]>`
          SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
           WHERE p.owner_user_id = ${me}::uuid AND p.kind = 'WEEK' AND p.deleted_at IS NULL
             AND NOT (p.status = ANY(${cancelled}::text[]))
             AND pp.start_date <= ${date}::date AND pp.end_date >= ${date}::date
           ORDER BY p.created_at DESC LIMIT 1`;
        if (week)
          throw new AppError('CONFLICT', 'Your weekly plan covers this day. Propose a change to it instead.', {
            reason: 'WEEK_PLAN_COVERS',
            weekPlanId: week.id,
          });
        const cal = await this.generation.calendarOf(tx, c.tenantId, me, date, date);
        const off = cal.nonWorking.find((n) => n.date === date);
        if (off)
          throw invalid('This is not a working day for you', [
            { path: 'date', code: 'NON_WORKING_DAY', params: { reason: off.reason } },
          ]);
        let plan = await this.plans.createIn(tx, c, {
          kind: 'DAY',
          date,
          ownerUserId: me,
          title: input.title,
          notes: input.notes,
          items: input.items.map((it) => ({ ...it, date: it.date ?? date })),
        });
        if (input.submit) plan = await this.plans.transitionIn(tx, c, authz, plan, 'submit', null, { trusted: true });
        return this.plans.detailOf(tx, c, authz, plan);
      },
      { timeoutMs: 60_000 },
    );
  }
}
