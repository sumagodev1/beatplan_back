import { Global, Injectable, Module } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { InsightsFactsJob } from './insights-jobs.js';
import { TenantStepsJob } from './tenant-steps.job.js';

/**
 * Phase 9 per-organization jobs (PHASE9_CONTRACT §10.4). The modules add their steps in onModuleInit:
 * field.maintenance — autoCheckout, dayClose, noCheckIn, offlineAlerts, taskOverdue, slaTimers, filesPending.
 */
@Injectable()
export class FieldMaintenanceJob extends TenantStepsJob {
  readonly key = 'field.maintenance';
  readonly description =
    'Field day: auto check-out, day close, no check-in triggers, tracking offline alerts, overdue tasks, SLA timers, missing uploads';
  readonly runAt = '00:00';
  override readonly repeatEveryMinutes = 5;
  constructor(prisma: PrismaService, entitlements: EntitlementService) {
    super(prisma, entitlements);
  }
}

/** files.maintenance — purge objects of deleted / expired files, storage usage. */
@Injectable()
export class FilesMaintenanceJob extends TenantStepsJob {
  readonly key = 'files.maintenance';
  readonly description = 'Deletes objects of deleted / expired / rejected files (metadata kept)';
  readonly runAt = '02:30';
  constructor(prisma: PrismaService, entitlements: EntitlementService) {
    super(prisma, entitlements);
  }
}

/** leave.accrual — monthly accrual, year-end carry-forward / lapse (acts on boundaries, idempotent). */
@Injectable()
export class LeaveAccrualJob extends TenantStepsJob {
  readonly key = 'leave.accrual';
  readonly description = 'Leave accrual on the first day of the month; carry-forward / lapse at year end';
  readonly runAt = '00:30';
  constructor(prisma: PrismaService, entitlements: EntitlementService) {
    super(prisma, entitlements);
  }
}

/** tracking.maintenance — partitions ahead, daily summaries, raw retention purge. */
@Injectable()
export class TrackingMaintenanceJob extends TenantStepsJob {
  readonly key = 'tracking.maintenance';
  readonly description = 'Location partitions ahead, daily distance summaries, retention purge';
  readonly runAt = '01:30';
  constructor(prisma: PrismaService, entitlements: EntitlementService) {
    super(prisma, entitlements);
  }
}

/** roads.maintenance — Google Roads lines; a job of its own, so that a slow Google delays nothing else. */
@Injectable()
export class RoadsMaintenanceJob extends TenantStepsJob {
  readonly key = 'roads.maintenance';
  readonly description = 'Google Roads: deletes lines at the end of their time, asks for the waiting days';
  readonly runAt = '00:00';
  override readonly repeatEveryMinutes = 5;
  constructor(prisma: PrismaService, entitlements: EntitlementService) {
    super(prisma, entitlements);
  }
}

@Global()
@Module({
  providers: [
    FieldMaintenanceJob,
    FilesMaintenanceJob,
    LeaveAccrualJob,
    TrackingMaintenanceJob,
    InsightsFactsJob,
    RoadsMaintenanceJob,
  ],
  exports: [
    FieldMaintenanceJob,
    FilesMaintenanceJob,
    LeaveAccrualJob,
    TrackingMaintenanceJob,
    InsightsFactsJob,
    RoadsMaintenanceJob,
  ],
})
export class FieldJobsModule {}
