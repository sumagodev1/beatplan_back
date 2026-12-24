import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantStepsJob } from './tenant-steps.job.js';

/**
 * insights.facts (PHASE11_CONTRACT §2.6, §8.5) — per organization under one session lock, every 5 minutes: monthly
 * partitions ahead, the 00:10 rollover, the marked person-days in short chunks, the period facts every 30 minutes.
 * The steps are added by `FactsService.onModuleInit`.
 */
@Injectable()
export class InsightsFactsJob extends TenantStepsJob {
  readonly key = 'insights.facts';
  readonly description =
    'KPI facts: partitions ahead, 00:10 rollover, marked person-days in short chunks, period facts (coverage)';
  readonly runAt = '00:00';
  override readonly repeatEveryMinutes = 5;
  constructor(prisma: PrismaService, entitlements: EntitlementService) {
    super(prisma, entitlements);
  }
}
