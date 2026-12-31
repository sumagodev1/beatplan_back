import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ModuleRef } from '@nestjs/core';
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
import { CardGate, personOf } from '../insights/card-gate.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import type { GuardedRequest } from '../common/guards/guard-utils.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import type { FigureCaller } from './target-figures.js';
import { TargetsService } from './targets.service.js';

export const TARGETS_MODULE = 'targets';

/** Keys and modules of the request: the values come from the figures, which check them (§2.8). */
async function callerOf(e: EntitlementService, auth: AuthContext, req: Request): Promise<FigureCaller> {
  const g = req as GuardedRequest;
  return { auth, authz: authzOf(req), modules: new Set(await e.enabledModules(g.beatplan!.tenant!)) };
}

/** The values are figures: they wait at the gate of the cards (P11-K81), here and never in the service. */
const gated = <T>(refs: ModuleRef, auth: AuthContext, work: () => Promise<T>): Promise<T> =>
  refs.get(CardGate, { strict: false }).run(personOf(auth), work);

/** PHASE8_CONTRACT §4 / §11.3 — targets, allocations, achievement (module targets; KPI definitions: insights/kpi). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequiresModule(TARGETS_MODULE)
export class TargetsController {
  constructor(
    private readonly s: TargetsService,
    private readonly entitlements: EntitlementService,
    private readonly refs: ModuleRef,
  ) {}

  private caller(auth: AuthContext, req: Request) {
    return callerOf(this.entitlements, auth, req);
  }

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
  async achievement(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    const q = parseOrThrow(AchievementQuery, query);
    const caller = await this.caller(auth, req);
    return gated(this.refs, auth, () => this.s.achievement(caller, q));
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
  async create(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    const input = parseOrThrow(TargetCreateRequest, body);
    return this.s.create(await this.caller(auth, req), input);
  }

  @Get('targets/:id')
  @RequirePermissions(PERM.targetView)
  @ApiOperation({ summary: 'Target with its allocation tree (visible part), remaining per level and achievement' })
  @ApiEnvelope('TargetDetail')
  async detail(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    const target = uuidParam(id);
    return this.s.detail(await this.caller(auth, req), target);
  }

  @Patch('targets/:id')
  @RequirePermissions(PERM.targetEdit)
  @ApiOperation({ summary: 'Change the target value / notes (not below what is allocated; reason kept in history)' })
  @ApiZodBody('TargetUpdateRequest')
  @ApiEnvelope('TargetDetail')
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const [target, input] = [uuidParam(id), parseOrThrow(TargetUpdateRequest, body)];
    return this.s.update(await this.caller(auth, req), target, input);
  }

  @Put('targets/:id/allocations')
  @Idempotent()
  @RequirePermissions(PERM.targetAllocate)
  @ApiOperation({
    summary: 'Set the shares of one parent (the target or one allocation) for child nodes / people; children ≤ parent',
  })
  @ApiZodBody('TargetAllocateRequest')
  @ApiEnvelope('TargetDetail')
  async allocate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const [target, input] = [uuidParam(id), parseOrThrow(TargetAllocateRequest, body)];
    return this.s.allocate(await this.caller(auth, req), target, input);
  }

  @Post('targets/:id/transitions')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.targetPublish)
  @ApiOperation({ summary: 'Publish (approval engine when a rule matches) or unpublish a target' })
  @ApiZodBody('TargetTransitionRequest')
  @ApiEnvelope('TargetDetail')
  async transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const [target, input] = [uuidParam(id), parseOrThrow(TargetTransitionRequest, body)];
    return this.s.transition(await this.caller(auth, req), target, input);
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
    private readonly entitlements: EntitlementService,
    private readonly refs: ModuleRef,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'My published targets of the current MONTH / WEEK: Target / Planned / Actual / Gap / %' })
  @ApiZodQuery(MobileTargetsQuery)
  @ApiEnvelope('MobileTargets')
  async mine(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.targets));
    const q = parseOrThrow(MobileTargetsQuery, query);
    const caller = await callerOf(this.entitlements, auth, req);
    return gated(this.refs, auth, () => this.s.mine(caller, q));
  }
}
