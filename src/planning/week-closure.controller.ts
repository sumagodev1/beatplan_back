import { Body, Controller, Get, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow } from '../common/validation/parse.js';
import { WeekCloseRequest, WeekClosuresQuery, WeekSummaryQuery } from '../contracts/planning.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { PLANNING_MODULE } from './plan-store.js';
import { WeekClosureService } from './week-closure.service.js';

/** PHASE8_CONTRACT §6 / §11.6 — week closure and the week summary (web). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/planning')
@SkipDevice()
@RequiresModule(PLANNING_MODULE)
export class WeekClosureController {
  constructor(private readonly s: WeekClosureService) {}

  @Post('weeks/close')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.periodClose)
  @ApiOperation({
    summary: 'Close an ended week: pending flagged, open work carried to next week, plans completed, summary frozen',
  })
  @ApiZodBody('WeekCloseRequest')
  @ApiEnvelope('WeekClosureRow')
  close(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.close(auth, parseOrThrow(WeekCloseRequest, body));
  }

  @Get('week-closures')
  @RequireAnyPermission(PERM.periodClose, PERM.planView)
  @ApiOperation({ summary: 'Week closure runs (job or manual), newest first' })
  @ApiZodQuery(WeekClosuresQuery)
  @ApiEnvelope('WeekClosureList', { paginated: true })
  async closures(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(WeekClosuresQuery, query);
    const r = await this.s.closures(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('weeks/summary')
  @RequireAnyPermission(PERM.planView, PERM.periodClose, PERM.exceptionView)
  @ApiOperation({
    summary: 'Week summary (Planned / Completed / Missed / Pending / Carried Forward / Sales / Collection / %) by node',
  })
  @ApiZodQuery(WeekSummaryQuery)
  @ApiEnvelope('WeekSummary')
  summary(@Auth() auth: AuthContext, @Query() query: unknown) {
    return this.s.summary(auth, parseOrThrow(WeekSummaryQuery, query));
  }
}

/** My week summary on the phone (gate `mobile.plans`). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/plans')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(PLANNING_MODULE)
export class MobileWeekSummaryController {
  constructor(
    private readonly s: WeekClosureService,
    private readonly gates: GatesService,
  ) {}

  @Get('week-summary')
  @ApiOperation({ summary: 'My week summary (frozen when the week is closed)' })
  @ApiZodQuery(WeekSummaryQuery)
  @ApiEnvelope('WeekSummary')
  async mine(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.plans));
    const q = parseOrThrow(WeekSummaryQuery, query);
    return this.s.summary(auth, { ...q, nodeId: undefined, userId: undefined }, { self: true });
  }
}
