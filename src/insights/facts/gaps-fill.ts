import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { IsoDay } from '../../common/dates.js';
import { logger } from '../../common/logging/logger.js';
import { InsightsFactsJob } from '../../jobs/insights-jobs.js';
import type { StepRound, StepTx } from '../../jobs/tenant-steps.job.js';
import { FactsService } from './facts.service.js';
import { type FailedDay, TrackingFacts } from './sources/tracking-facts.js';

/** Technical limits of the step (P11-C89), not organization policy. */
export const GAPS_FILL = {
  /** one run stops after this; the next run (5 minutes later) goes on */
  budgetMs: 60_000,
  /** person-days per transaction, at most */
  chunk: 500,
  /** person-days per statement */
  slice: 25,
  /** a transaction begins no new statement after this: its people are locked, and a check-in of theirs waits */
  holdMs: 1_000,
} as const;

/**
 * Step `gaps` of `insights.facts` (P11-C89): stores the gaps of the days that were calculated before there was a column
 * for them, newest first, in short transactions under the locks of the facts, with the budget that the late steps of all
 * organizations share. Until then the report RPT-07 calculates such days when they are asked for, as far as it can. Once
 * they are filled the step finds nothing: new days get their gaps together with their other figures. A day that can't be
 * calculated is logged and left out of this run, so the days behind it are filled; the next run tries it again.
 */
@Injectable()
export class GapsFill implements OnModuleInit {
  /** a test may narrow them */
  readonly limits: { -readonly [K in keyof typeof GAPS_FILL]: number } = { ...GAPS_FILL };

  constructor(
    private readonly job: InsightsFactsJob,
    private readonly facts: FactsService,
    private readonly tracking: TrackingFacts,
  ) {}

  onModuleInit(): void {
    this.job.addStep({
      key: 'gaps',
      // after the backfill: the figures of a day come before their details
      order: 26,
      late: true,
      runChunked: (inTx, tenantId, day, _h, now, round) => this.run(inTx, tenantId, day, now, round),
    });
  }

  async run(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    now: Date = new Date(),
    round: StepRound = { startedMs: performance.now() },
  ): Promise<Record<string, number>> {
    const spent = () => performance.now() - round.startedMs > this.limits.budgetMs;
    // as the backfill: after the budget is spent an organization waits for the next round, which begins with it
    if (round.worked && spent()) {
      if (!round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: false });
      return {};
    }
    round.worked = true;
    let filled = 0;
    const failed: FailedDay[] = [];
    for (;;) {
      const r = await inTx(async (tx) =>
        this.tracking.fillGaps(
          tx,
          await this.facts.context(tx, tenantId, today, now),
          this.limits,
          (users) => this.facts.lockPeople(tx, tenantId, users),
          failed,
        ),
      );
      filled += r.filled;
      for (const { error, ...pair } of r.failed)
        logger.error({ tenantId, ...pair, err: error }, 'insights.facts gaps of a person-day could not be stored');
      failed.push(...r.failed);
      if (!r.more) break;
      if (spent()) {
        if (!round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: true });
        break;
      }
    }
    return {
      ...(filled ? { gapDaysFilled: filled } : {}),
      ...(failed.length ? { gapDaysFailed: failed.length } : {}),
    };
  }
}
