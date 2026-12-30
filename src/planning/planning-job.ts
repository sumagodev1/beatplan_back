import { Injectable } from '@nestjs/common';
import { addDays, todayIn, type IsoDay } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { retryOnSerializationFailure } from '../common/prisma-errors.js';
import type { JobContext, ScheduledJob } from '../jobs/scheduled-job.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { PeriodsService } from './periods.service.js';
import { PlanGenerationService } from './plan-generation.service.js';

/**
 * One step of the planning job for one organization (its local day + time), in its own short transaction. Steps run
 * in `order` (explicit, review M7); a failing step is logged and counted, the next steps still run. `modules`: the
 * step runs only while every listed module is enabled for the organization (review SEC8-L5).
 */
export type PlanningStep = {
  key: string;
  order: number;
  modules?: string[];
  run: (tx: Tx, tenantId: string, day: IsoDay, nowHhMm: string) => Promise<Record<string, number>>;
  /**
   * Instead of `run`: the step opens its own transactions (one per record, SEC10-2 M5) — its failures stay its own and
   * it reports them in its counts.
   */
  runAlone?: (tenantId: string, day: IsoDay, nowHhMm: string) => Promise<Record<string, number>>;
};

/** How often a step (or a week closed by hand) that lost a deadlock starts again at once. */
export const STEP_RETRIES = 2;

/** Step order (lower first): the week closure runs before the daily plans so carried work reaches them (H2). */
export const STEP_ORDER = {
  periods: 10,
  weekClose: 20,
  /** Phase 10 (§11.9.6): own daily plans whose day passed unpublished are cancelled (before the daily plans) */
  ownPlanExpiry: 25,
  daily: 30,
  exceptions: 40,
  presentNoVisit: 50,
  issues: 60,
  kpi: 70,
} as const;

/**
 * planning.maintenance (PHASE8_CONTRACT §1–§6, in-process scheduler until BullMQ — GAPS), every 30 minutes, per
 * organization under its advisory lock, each step in its own transaction (RLS): planning periods through the horizon,
 * daily plans of today and tomorrow from approved weekly plans; later modules add steps (missed / present-no-visit
 * exceptions, carry-forward escalation, issue SLA, week closure). Every step is idempotent.
 */
@Injectable()
export class PlanningMaintenanceJob implements ScheduledJob {
  readonly key = 'planning.maintenance';
  readonly description =
    'Planning periods, daily plans from approved weekly plans, exceptions, escalations, issue SLA, week closure';
  readonly runAt = '00:00';
  readonly repeatEveryMinutes = 30;
  private readonly steps: PlanningStep[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly periods: PeriodsService,
    private readonly generation: PlanGenerationService,
    private readonly entitlements: EntitlementService,
  ) {
    this.steps.push(
      {
        key: 'periods',
        order: STEP_ORDER.periods,
        modules: ['beat_planning'],
        run: async (tx, t) => ({ periods: (await this.periods.generateFor(tx, t)).created }),
      },
      {
        key: 'daily',
        order: STEP_ORDER.daily,
        modules: ['beat_planning'],
        run: async (tx, t, day) => {
          // B3: moved work waiting for running weekly plans is appended first, so the daily plans include it
          const w = await this.generation.absorbWaitingIn(tx, t, day, null, null);
          const a = await this.generation.generateDailyIn(tx, t, day, null, null);
          const b = await this.generation.generateDailyIn(tx, t, addDays(day, 1), null, null);
          return {
            dailyPlans: a.plans + b.plans,
            dailyItems: a.items + b.items,
            weeksStarted: a.started + b.started,
            waitingAbsorbed: w.items,
          };
        },
      },
    );
  }

  addStep(step: PlanningStep): void {
    this.steps.push(step);
  }

  /** All steps for one organization (tests, manual runs): each in its own transaction, failures isolated. */
  async runTenant(tenantId: string, day?: IsoDay, nowHhMm?: string): Promise<Record<string, number>> {
    const totals: Record<string, number> = {};
    const t = await this.prisma.client.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const localDay = day ?? todayIn(t.timezone);
    const now =
      nowHhMm ??
      new Intl.DateTimeFormat('en-GB', {
        timeZone: t.timezone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date());
    const modules = new Set(await this.entitlements.enabledModules(tenantId));
    for (const s of [...this.steps].sort((a, b) => a.order - b.order)) {
      if (s.modules?.some((m) => !modules.has(m))) {
        totals.stepsSkipped = (totals.stepsSkipped ?? 0) + 1;
        continue;
      }
      try {
        const r = s.runAlone
          ? await s.runAlone(tenantId, localDay, now)
          : // a step that lost a deadlock against somebody at work is rolled back whole: once more at once, not at the
            // next run
            await retryOnSerializationFailure(
              () =>
                this.prisma.withTenant(tenantId, (tx) => s.run(tx, tenantId, localDay, now), { timeoutMs: 600_000 }),
              STEP_RETRIES,
            );
        for (const [k, v] of Object.entries(r)) totals[k] = (totals[k] ?? 0) + v;
      } catch (err) {
        totals.stepsFailed = (totals.stepsFailed ?? 0) + 1;
        logger.error({ err, tenantId, step: s.key }, 'planning maintenance step failed');
      }
    }
    return totals;
  }

  async run(ctx: JobContext) {
    const tenants = await this.prisma.client.tenant.findMany({
      where: { status: { in: ['ACTIVE', 'TRIAL'] }, ...(ctx.tenantId ? { id: ctx.tenantId } : {}) },
      select: { id: true },
    });
    const totals: Record<string, number> = {};
    let attempted = 0;
    let failed = 0;
    let skipped = 0;
    for (const t of tenants) {
      attempted++;
      try {
        // one runner per organization: a session lock on its own connection, no idle transaction (review M7)
        const r = await this.prisma.withSessionLock(`planning.maintenance:${t.id}`, () =>
          this.runTenant(t.id, ctx.asOfFixed ? ctx.asOf : undefined),
        );
        if (!r.locked) {
          skipped++;
          continue;
        }
        for (const [k, v] of Object.entries(r.value)) totals[k] = (totals[k] ?? 0) + v;
        if (r.value.stepsFailed) failed++;
      } catch (err) {
        failed++;
        logger.error({ err, tenantId: t.id }, 'planning maintenance failed for organization');
      }
    }
    return { organizations: tenants.length, attempted, failed, skipped, ...totals };
  }
}
