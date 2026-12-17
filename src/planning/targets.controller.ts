import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  AchievementQuery,
  MobileTargetsQuery,
  TargetAllocateRequest,
  TargetCreateRequest,
  TargetsQuery,
  TargetTransitionRequest,
  TargetUpdateRequest,
} from '../contracts/planning.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { TargetsService } from './targets.service.js';

export const TARGETS_MODULE = 'targets';

/** PHASE8_CONTRACT §4 / §11.3 — targets, allocations, achievement, KPI definitions (module targets). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequiresModule(TARGETS_MODULE)
export class TargetsController {
  constructor(private readonly s: TargetsService) {}

  @Get('targets')
  @RequirePermissions(PERM.targetView)
  @ApiOperation({ summary: 'Targets (period, node, type, status) visible in my scope, with allocated / remaining' })
  @ApiZodQuery(TargetsQuery)
  @ApiEnvelope('TargetList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(TargetsQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('targets/achievement')
  @RequirePermissions(PERM.targetView)
  @ApiOperation({ summary: 'Target / Planned / Actual / Gap / Achievement % of a node subtree or a person, plus KPIs' })
  @ApiZodQuery(AchievementQuery)
  @ApiEnvelope('AchievementResult')
  achievement(@Auth() auth: AuthContext, @Query() query: unknown) {
    return this.s.achievement(auth, parseOrThrow(AchievementQuery, query));
  }

  @Get('kpi-definitions')
  @RequireAnyPermission(PERM.targetView, PERM.targetEdit)
  @ApiOperation({ summary: 'KPI definitions of the organization (BUILD_GUIDE I.7.1 catalogue, versioned)' })
  @ApiEnvelope('KpiDefinitionList')
  kpis(@Auth() auth: AuthContext) {
    return this.s.kpiDefinitions(auth);
  }

  @Post('targets')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.targetEdit)
  @ApiOperation({
    summary: 'Create a target for a period (MONTH / WEEK), reporting node (default root) and target type',
  })
  @ApiZodBody('TargetCreateRequest')
  @ApiEnvelope('TargetDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.create(auth, parseOrThrow(TargetCreateRequest, body));
  }

  @Get('targets/:id')
  @RequirePermissions(PERM.targetView)
  @ApiOperation({ summary: 'Target with its allocation tree (visible part), remaining per level and achievement' })
  @ApiEnvelope('TargetDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.detail(auth, uuidParam(id));
  }

  @Patch('targets/:id')
  @RequirePermissions(PERM.targetEdit)
  @ApiOperation({ summary: 'Change the target value / notes (not below what is allocated; reason kept in history)' })
  @ApiZodBody('TargetUpdateRequest')
  @ApiEnvelope('TargetDetail')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.update(auth, uuidParam(id), parseOrThrow(TargetUpdateRequest, body));
  }

  @Put('targets/:id/allocations')
  @Idempotent()
  @RequirePermissions(PERM.targetAllocate)
  @ApiOperation({
    summary: 'Set the shares of one parent (the target or one allocation) for child nodes / people; children ≤ parent',
  })
  @ApiZodBody('TargetAllocateRequest')
  @ApiEnvelope('TargetDetail')
  allocate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.allocate(auth, uuidParam(id), parseOrThrow(TargetAllocateRequest, body));
  }

  @Post('targets/:id/transitions')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.targetPublish)
  @ApiOperation({ summary: 'Publish (approval engine when a rule matches) or unpublish a target' })
  @ApiZodBody('TargetTransitionRequest')
  @ApiEnvelope('TargetDetail')
  transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.transition(auth, uuidParam(id), parseOrThrow(TargetTransitionRequest, body));
  }

  @Get('targets/:id/history')
  @RequirePermissions(PERM.targetView)
  @ApiOperation({ summary: 'Target history (append-only): values, allocations, publish, who and why' })
  @ApiEnvelope('TargetHistoryList')
  history(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.historyList(auth, uuidParam(id));
  }
}

@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/targets')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(TARGETS_MODULE)
export class MobileTargetsController {
  constructor(
    private readonly s: TargetsService,
    private readonly gates: GatesService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'My published targets of the current MONTH / WEEK: Target / Planned / Actual / Gap / %' })
  @ApiZodQuery(MobileTargetsQuery)
  @ApiEnvelope('MobileTargets')
  async mine(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.targets));
    return this.s.mine(auth, parseOrThrow(MobileTargetsQuery, query));
  }
}
