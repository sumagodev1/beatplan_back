import { Injectable } from '@nestjs/common';
import { addDays, todayIn, type IsoDay } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import type { JobContext, ScheduledJob } from '../jobs/scheduled-job.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PeriodsService } from './periods.service.js';
import { PlanGenerationService } from './plan-generation.service.js';

/** One step of the planning job for one organization (its local day + time), in its own transaction. */
export type PlanningStep = {
  key: string;
  run: (tx: Tx, tenantId: string, day: IsoDay, nowHhMm: string) => Promise<Record<string, number>>;
};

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
  ) {
    this.steps.push(
      { key: 'periods', run: async (tx, t) => ({ periods: (await this.periods.generateFor(tx, t)).created }) },
      {
        key: 'daily',
        run: async (tx, t, day) => {
          const a = await this.generation.generateDailyIn(tx, t, day, null, null);
          const b = await this.generation.generateDailyIn(tx, t, addDays(day, 1), null, null);
          return { dailyPlans: a.plans + b.plans, dailyItems: a.items + b.items, weeksStarted: a.started + b.started };
        },
      },
    );
  }

  addStep(step: PlanningStep): void {
    this.steps.push(step);
  }

  /** All steps for one organization (tests, manual runs). */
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
    for (const s of this.steps) {
      const r = await this.prisma.withTenant(tenantId, (tx) => s.run(tx, tenantId, localDay, now), {
        timeoutMs: 600_000,
      });
      for (const [k, v] of Object.entries(r)) totals[k] = (totals[k] ?? 0) + v;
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
        await this.prisma.withTenant(
          t.id,
          async (lockTx) => {
            const [got] = await lockTx.$queryRaw<{ ok: boolean }[]>`
              SELECT pg_try_advisory_xact_lock(hashtext(${`planning.maintenance:${t.id}`})) AS ok`;
            if (!got?.ok) {
              skipped++;
              return;
            }
            const r = await this.runTenant(t.id, ctx.asOfFixed ? ctx.asOf : undefined);
            for (const [k, v] of Object.entries(r)) totals[k] = (totals[k] ?? 0) + v;
          },
          { timeoutMs: 1_800_000 },
        );
      } catch (err) {
        failed++;
        logger.error({ err, tenantId: t.id }, 'planning maintenance failed for organization');
      }
    }
    return { organizations: tenants.length, attempted, failed, skipped, ...totals };
  }
}
