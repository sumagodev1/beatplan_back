import { type ExecutionContext, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AdminModule } from './admin/admin.module.js';
import { AppConfigModule } from './app-config/app-config.module.js';
import { AuthModule } from './auth/auth.module.js';
import { CommonModule } from './common/common.module.js';
import {
  authAttemptTracker,
  orgLookupTracker,
  probeTracker,
  THROTTLE_CLASS,
  type ThrottleClass,
} from './common/decorators/route-flags.js';
import { AllExceptionsFilter } from './common/errors/all-exceptions.filter.js';
import { AppVersionGuard } from './common/guards/app-version.guard.js';
import { AuthGuard } from './common/guards/auth.guard.js';
import { ChannelGuard } from './common/guards/channel.guard.js';
import { DeviceGuard } from './common/guards/device.guard.js';
import { OrgStatusGuard } from './common/guards/org-status.guard.js';
import { TenantGuard } from './common/guards/tenant.guard.js';
import { ResponseInterceptor } from './common/http/response.interceptor.js';
import { IdempotencyInterceptor } from './common/idempotency/idempotency.interceptor.js';
import { APP_CONFIG, ConfigModule } from './config/config.module.js';
import type { AppConfig } from './config/config.schema.js';
import { DevicesModule } from './devices/devices.module.js';
import { HealthController } from './health/health.controller.js';
import { WriteTransactionAge } from './health/write-transaction-age.js';
import { MobileModule } from './mobile/mobile.module.js';
import { PlatformGuard } from './platform/platform.guard.js';
import { PlatformModule } from './platform/platform.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { SyncModule } from './sync/sync.module.js';
import { VisitEventsModule } from './sync/visit-events.js';
import { TenantsModule } from './tenants/tenants.module.js';
import { SaasCoreModule } from './saas/saas-core.module.js';
import { BillingModule } from './saas/billing.module.js';
import { EntitlementGuard } from './saas/entitlement.guard.js';
import { SupportModule } from './support/support.module.js';
import { RbacModule } from './rbac/rbac.module.js';
import { HierarchyModule } from './hierarchy/hierarchy.module.js';
import { MastersModule } from './masters/masters.module.js';
import { EntitiesModule } from './entities/entities.module.js';
import { FormsModule } from './forms/forms.module.js';
import { WorkflowsModule } from './workflows/workflows.module.js';
import { ApprovalsModule } from './approvals/approvals.module.js';
import { OrgSetupModule } from './org-setup/org-setup.module.js';
import { PeopleModule } from './people/people.module.js';
import { GeoModule } from './geo/geo.module.js';
import { CustomersModule } from './customers/customers.module.js';
import { BeatsModule } from './beats/beats.module.js';
import { PlanningModule } from './planning/planning.module.js';
import { FieldJobsModule } from './jobs/field-jobs.js';
import { FilesModule } from './files/files.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { SyncHandlersModule } from './sync/sync-handlers.js';
import { AttendanceModule } from './attendance/attendance.module.js';
import { LeaveModule } from './leave/leave.module.js';
import { TrackingModule } from './tracking/tracking.module.js';
import { VisitsModule } from './visits/visits.module.js';
import { TasksModule } from './tasks/tasks.module.js';
import { ExpensesModule } from './expenses/expenses.module.js';
import { InsightsModule } from './insights/insights.module.js';
import { MonitoringModule } from './monitoring/monitoring.module.js';
import { ImportsModule } from './imports/imports.module.js';
import { PermissionGuard } from './rbac/permission.guard.js';

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    CommonModule,
    SaasCoreModule,
    RbacModule,
    HierarchyModule,
    MastersModule,
    EntitiesModule,
    FormsModule,
    WorkflowsModule,
    ApprovalsModule,
    OrgSetupModule,
    ImportsModule,
    PeopleModule,
    GeoModule,
    CustomersModule,
    BeatsModule,
    PlanningModule,
    FieldJobsModule,
    FilesModule,
    NotificationsModule,
    SyncHandlersModule,
    AttendanceModule,
    LeaveModule,
    TrackingModule,
    VisitsModule,
    TasksModule,
    ExpensesModule,
    MonitoringModule,
    InsightsModule,
    ThrottlerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) => {
        const only =
          (cls: ThrottleClass) =>
          (ctx: ExecutionContext): boolean =>
            Reflect.getMetadata(THROTTLE_CLASS, ctx.getHandler()) !== cls;
        return [
          { name: 'default', ttl: c.RATE_LIMIT_TTL_SECONDS * 1000, limit: c.RATE_LIMIT_MAX },
          {
            // Higher per-IP ceiling over all auth attempts from one address (checked first, so every attempt counts)
            name: 'authIp',
            ttl: c.AUTH_RATE_LIMIT_TTL_SECONDS * 1000,
            limit: c.AUTH_IP_RATE_LIMIT_MAX,
            skipIf: only('auth'),
          },
          {
            // Per IP + organization code + identifier (one person's attempts)
            name: 'auth',
            ttl: c.AUTH_RATE_LIMIT_TTL_SECONDS * 1000,
            limit: c.AUTH_RATE_LIMIT_MAX,
            skipIf: only('auth'),
            getTracker: authAttemptTracker,
          },
          {
            // Per-IP ceiling over all organization lookups (checked first; default tracker = IPv6 /64), SEC2-M3
            name: 'lookupIp',
            ttl: c.ORG_LOOKUP_RATE_LIMIT_TTL_SECONDS * 1000,
            limit: c.ORG_LOOKUP_IP_RATE_LIMIT_MAX,
            skipIf: only('lookup'),
          },
          {
            // Organization lookup (/auth/discover): per IP + org code, never the sign-in buckets
            name: 'lookup',
            ttl: c.ORG_LOOKUP_RATE_LIMIT_TTL_SECONDS * 1000,
            limit: c.ORG_LOOKUP_RATE_LIMIT_MAX,
            skipIf: only('lookup'),
            getTracker: orgLookupTracker,
          },
          {
            name: 'refresh',
            ttl: c.REFRESH_RATE_LIMIT_TTL_SECONDS * 1000,
            limit: c.REFRESH_RATE_LIMIT_MAX,
            skipIf: only('refresh'),
          },
          {
            name: 'probe',
            ttl: c.PROBE_RATE_LIMIT_TTL_SECONDS * 1000,
            limit: c.PROBE_RATE_LIMIT_MAX,
            skipIf: only('probe'),
            getTracker: probeTracker,
          },
        ];
      },
    }),
    AppConfigModule,
    AuthModule,
    DevicesModule,
    AdminModule,
    PlatformModule,
    MobileModule,
    VisitEventsModule,
    SyncModule,
    TenantsModule,
    BillingModule,
    SupportModule,
  ],
  controllers: [HealthController],
  providers: [
    WriteTransactionAge,
    // Guard chain — order matters (BUILD_GUIDE F.1). Platform routes are handled by PlatformGuard only; the tenant
    // chain skips them. PermissionGuard checks catalogue permissions (Phase 4); data scope is applied in the repository
    // layer (ScopeResolver); EntitlementGuard checks modules.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: PlatformGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: TenantGuard },
    { provide: APP_GUARD, useClass: OrgStatusGuard },
    { provide: APP_GUARD, useClass: AppVersionGuard },
    { provide: APP_GUARD, useClass: DeviceGuard },
    { provide: APP_GUARD, useClass: ChannelGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
    { provide: APP_GUARD, useClass: EntitlementGuard },
    // Outer → inner: envelope wraps everything; idempotency replays raw handler output.
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
