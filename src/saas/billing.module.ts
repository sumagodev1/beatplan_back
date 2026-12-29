import { Module } from '@nestjs/common';
import { ApprovalsMaintenanceJob } from '../approvals/approvals-job.js';
import { HierarchyMaintenanceJob } from '../hierarchy/hierarchy-jobs.js';
import {
  FieldMaintenanceJob,
  FilesMaintenanceJob,
  LeaveAccrualJob,
  TrackingMaintenanceJob,
  RoadsMaintenanceJob,
} from '../jobs/field-jobs.js';
import { InProcessJobScheduler } from '../jobs/in-process-scheduler.js';
import { InsightsFactsJob } from '../jobs/insights-jobs.js';
import { JobScheduler, SCHEDULED_JOBS, type ScheduledJob } from '../jobs/scheduled-job.js';
import { PlanningMaintenanceJob } from '../planning/planning-job.js';
import { TenantsModule } from '../tenants/tenants.module.js';
import { NotificationTemplateService } from '../common/notify/notification-templates.service.js';
import { IdempotencyPurgeJob, RenewalReminderJob, SubscriptionExpiryJob, UsageMeteringJob } from './billing-jobs.js';
import { CatalogueService } from './catalogue.service.js';
import { ManualPaymentGateway, PaymentGateway } from './payment-gateway.js';
import { PlatformBillingController } from './platform-billing.controller.js';
import { PlatformQuotasController } from './platform-quotas.controller.js';
import { PlatformReportsService } from './platform-reports.service.js';
import { QuotasService } from './quotas.service.js';
import { RenewalRemindersService } from './reminders.service.js';
import { SubscriptionsService } from './subscriptions.service.js';

/** Plans & billing (Phase 3 module 2): catalogue, subscriptions, manual payments, reminders, nightly jobs. */
@Module({
  imports: [TenantsModule],
  controllers: [PlatformBillingController, PlatformQuotasController],
  providers: [
    CatalogueService,
    SubscriptionsService,
    QuotasService,
    PlatformReportsService,
    { provide: PaymentGateway, useClass: ManualPaymentGateway },
    RenewalRemindersService,
    NotificationTemplateService,
    RenewalReminderJob,
    SubscriptionExpiryJob,
    UsageMeteringJob,
    IdempotencyPurgeJob,
    {
      provide: SCHEDULED_JOBS,
      useFactory: (...jobs: ScheduledJob[]) => jobs,
      inject: [
        SubscriptionExpiryJob,
        UsageMeteringJob,
        RenewalReminderJob,
        IdempotencyPurgeJob,
        HierarchyMaintenanceJob,
        ApprovalsMaintenanceJob,
        PlanningMaintenanceJob,
        FieldMaintenanceJob,
        FilesMaintenanceJob,
        LeaveAccrualJob,
        TrackingMaintenanceJob,
        InsightsFactsJob,
        RoadsMaintenanceJob,
      ],
    },
    { provide: JobScheduler, useClass: InProcessJobScheduler },
  ],
  exports: [CatalogueService, SubscriptionsService, QuotasService, JobScheduler, UsageMeteringJob],
})
export class BillingModule {}
