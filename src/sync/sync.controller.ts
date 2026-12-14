import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PULL_DATASETS, SyncPullQuery, SyncPushRequest, type SyncPushResponse } from '../contracts/sync.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel } from '../common/decorators/route-flags.js';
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
export class SyncController {
  constructor(
    private readonly pushService: SyncPushService,
    private readonly pullService: SyncPullService,
  ) {}

  @Post('push')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({
    summary:
      'Push offline outbox operations (max 100). One result per operation, same order. Idempotent by operationId. ' +
      'Already processed operations → DUPLICATE_ALREADY_PROCESSED (checked first). Inactive subscription → ' +
      'BLOCKED_BY_POLICY / SUBSCRIPTION_EXPIRED; module not enabled → BLOCKED_BY_POLICY / MODULE_NOT_ENABLED (not ' +
      'recorded: kept in the outbox, never lost).',
  })
  @ApiZodBody('SyncPushRequest')
  @ApiEnvelope('SyncPushResponse')
  async push(@Auth() auth: AuthContext, @Body() body: unknown): Promise<SyncPushResponse> {
    const { operations } = parseOrThrow(SyncPushRequest, body);
    return { results: await this.pushService.push(auth, operations) };
  }

  @Get('pull')
  @RequiresModule((req) => moduleOfDataset(req.query.dataset))
  @ApiOperation({
    summary:
      'Delta pull for one dataset with an opaque cursor. A dataset of a module the organization does not have → ' +
      '403 MODULE_NOT_ENABLED; inactive subscription → 403 SUBSCRIPTION_EXPIRED (every dataset, masters and ' +
      'terminology included)',
  })
  @ApiQuery({ name: 'dataset', enum: PULL_DATASETS })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiEnvelope('SyncPullResponse')
  pull(@Auth() auth: AuthContext, @Query() query: Record<string, unknown>) {
    const q = parseOrThrow(SyncPullQuery, { dataset: query.dataset, cursor: query.cursor || undefined });
    return this.pullService.pull(auth, q.dataset, q.cursor);
  }
}
