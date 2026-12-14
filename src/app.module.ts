import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppConfigController } from './app-config/app-config.controller.js';
import { AppVersionService } from './app-config/app-version.service.js';
import { AuthModule } from './auth/auth.module.js';
import { CommonModule } from './common/common.module.js';
import { AllExceptionsFilter } from './common/errors/all-exceptions.filter.js';
import { AppVersionGuard } from './common/guards/app-version.guard.js';
import { AuthGuard } from './common/guards/auth.guard.js';
import { DeviceGuard } from './common/guards/device.guard.js';
import { OrgStatusGuard } from './common/guards/org-status.guard.js';
import { TenantGuard } from './common/guards/tenant.guard.js';
import { ResponseInterceptor } from './common/http/response.interceptor.js';
import { IdempotencyInterceptor } from './common/idempotency/idempotency.interceptor.js';
import { APP_CONFIG, ConfigModule } from './config/config.module.js';
import type { AppConfig } from './config/config.schema.js';
import { DevicesModule } from './devices/devices.module.js';
import { HealthController } from './health/health.controller.js';
import { MobileModule } from './mobile/mobile.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { SyncModule } from './sync/sync.module.js';

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    CommonModule,
    ThrottlerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) => [
        { name: 'default', ttl: c.RATE_LIMIT_TTL_SECONDS * 1000, limit: c.RATE_LIMIT_MAX },
      ],
    }),
    AuthModule,
    DevicesModule,
    MobileModule,
    SyncModule,
  ],
  controllers: [HealthController, AppConfigController],
  providers: [
    AppVersionService,
    // Guard chain — order matters (BUILD_GUIDE F.1). Channel / permission / scope / entitlement guards
    // are added in Phases 3–4 after DeviceGuard.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: TenantGuard },
    { provide: APP_GUARD, useClass: OrgStatusGuard },
    { provide: APP_GUARD, useClass: AppVersionGuard },
    { provide: APP_GUARD, useClass: DeviceGuard },
    // Outer → inner: envelope wraps everything; idempotency replays raw handler output.
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
