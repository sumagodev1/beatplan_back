import { Body, Controller, Get, HttpCode, Optional, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AppVersionService } from '../app-config/app-version.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';
import type { GuardedRequest } from '../common/guards/guard-utils.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { PERM, SYNC_PULL_GATES } from '../rbac/permission-keys.js';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PULL_DATASETS, SyncPullQuery, SyncPushRequest, type SyncPushResponse } from '../contracts/sync.js';
import { DevicesService } from '../devices/devices.service.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel } from '../common/decorators/route-flags.js';
import { ForOwnPerson } from '../common/guards/own-person.guard.js';
import { parseOrThrow } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { moduleOfDataset } from '../saas/module-keys.js';
import { SyncPullService } from './sync-pull.service.js';
import { SyncPushService } from './sync-push.service.js';

@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/sync')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
export class SyncController {
  constructor(
    private readonly pushService: SyncPushService,
    private readonly pullService: SyncPullService,
    private readonly gates: GatesService,
    @Optional() private readonly versions?: AppVersionService,
    @Optional() private readonly devices?: DevicesService,
  ) {}

  /**
   * Phase 10 (PHASE10_CONTRACT §7.4, D-12): a build ≥ the platform's `deviceTimeRequiredFromBuild` must send
   * `deviceTime` (skew correction); older builds keep the NO_DEVICE_TIME flag path.
   */
  private async assertDeviceTime(deviceTime: string | undefined): Promise<void> {
    if (deviceTime || !this.versions) return;
    const c = RequestContext.get();
    if (!c?.platform || c.appBuild === undefined) return;
    const from = (await this.versions.getPolicy(c.platform))?.deviceTimeRequiredFromBuild ?? null;
    if (from !== null && c.appBuild >= from)
      throw new AppError('VALIDATION_FAILED', 'deviceTime is required by this app build', [
        { path: 'deviceTime', code: 'REQUIRED', params: { fromBuild: from } },
      ]);
  }

  @Post('push')
  @HttpCode(200)
  @ForOwnPerson()
  @Idempotent({ repeatable: true, volatile: ['forUserId'] })
  @ApiOperation({
    summary:
      'Push offline outbox operations (max 100). One result per operation, same order. Idempotent by operationId. ' +
      'Already processed operations → DUPLICATE_ALREADY_PROCESSED (checked first). Inactive subscription → ' +
      'BLOCKED_BY_POLICY / SUBSCRIPTION_EXPIRED; module not enabled → BLOCKED_BY_POLICY / MODULE_NOT_ENABLED (not ' +
      "recorded: kept in the outbox, never lost). Phase 4: an operation outside the caller's permissions → " +
      'BLOCKED_BY_POLICY / FORBIDDEN details.permission; disclosure not accepted → BLOCKED_BY_POLICY / FORBIDDEN ' +
      'details.reason LOCATION_DISCLOSURE (also not recorded). Phase 10: a build ≥ the platform setting ' +
      'deviceTimeRequiredFromBuild without deviceTime → 400 VALIDATION_FAILED [{ path: deviceTime, code: REQUIRED }]. ' +
      'P11-C82: forUserId of somebody else → 409 PERSON_MISMATCH, no operation was looked at.',
  })
  @ApiZodBody('SyncPushRequest')
  @ApiEnvelope('SyncPushResponse')
  async push(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request): Promise<SyncPushResponse> {
    const { operations, deviceTime, unsent } = parseOrThrow(SyncPushRequest, body);
    await this.assertDeviceTime(deviceTime);
    const authz = authzOf(req);
    const actor = {
      ...auth,
      authz: {
        permissions: authz.permissions,
        locationDisclosureAccepted: (req as GuardedRequest).beatplan?.locationDisclosureAccepted === true,
        gates: await this.gates.gates(),
      },
    };
    const results = await this.pushService.push(actor, operations, undefined, { deviceTime });
    if (unsent) await this.devices?.reportUnsent(auth, unsent);
    return { results };
  }

  @Get('pull')
  @RequiresModule((req) => moduleOfDataset(req.query.dataset))
  @ApiOperation({
    summary:
      'Delta pull for one dataset with an opaque cursor. A dataset of a module the organization does not have → ' +
      '403 MODULE_NOT_ENABLED; inactive subscription → 403 SUBSCRIPTION_EXPIRED (every dataset, masters and ' +
      'terminology included). Phase 4: business datasets need one of their any-of permissions (403 FORBIDDEN ' +
      "details.permission) and are limited to the caller's data scope",
  })
  @ApiQuery({ name: 'dataset', enum: PULL_DATASETS })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiEnvelope('SyncPullResponse')
  async pull(@Auth() auth: AuthContext, @Query() query: Record<string, unknown>, @Req() req: Request) {
    const q = parseOrThrow(SyncPullQuery, { dataset: query.dataset, cursor: query.cursor || undefined });
    const gate = SYNC_PULL_GATES[q.dataset];
    const anyOf = gate ? await this.gates.anyOf(gate) : [];
    if (gate) assertAnyHeld(req, anyOf);
    return this.pullService.pull(auth, q.dataset, q.cursor, anyOf);
  }
}
