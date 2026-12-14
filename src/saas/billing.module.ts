import { Module } from '@nestjs/common';
import { InProcessJobScheduler } from '../jobs/in-process-scheduler.js';
import { JobScheduler, SCHEDULED_JOBS, type ScheduledJob } from '../jobs/scheduled-job.js';
import { TenantsModule } from '../tenants/tenants.module.js';
import { RenewalReminderJob, SubscriptionExpiryJob, UsageMeteringJob } from './billing-jobs.js';
import { CatalogueService } from './catalogue.service.js';
import { ManualPaymentGateway, PaymentGateway } from './payment-gateway.js';
import { PlatformBillingController } from './platform-billing.controller.js';
import { SubscriptionsService } from './subscriptions.service.js';

/** Plans & billing (Phase 3 module 2): catalogue, subscriptions, manual payments, reminders, nightly jobs. */
@Module({
  imports: [TenantsModule],
  controllers: [PlatformBillingController],
  providers: [
    CatalogueService,
    SubscriptionsService,
    { provide: PaymentGateway, useClass: ManualPaymentGateway },
    RenewalReminderJob,
    SubscriptionExpiryJob,
    UsageMeteringJob,
    {
      provide: SCHEDULED_JOBS,
      useFactory: (...jobs: ScheduledJob[]) => jobs,
      inject: [SubscriptionExpiryJob, UsageMeteringJob, RenewalReminderJob],
    },
    { provide: JobScheduler, useClass: InProcessJobScheduler },
  ],
  exports: [CatalogueService, SubscriptionsService, JobScheduler, UsageMeteringJob],
})
export class BillingModule {}
