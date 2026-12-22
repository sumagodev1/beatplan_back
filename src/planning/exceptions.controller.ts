import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  CarryForwardReassignRequest,
  CarryForwardsQuery,
  ExceptionActionRequest,
  ExceptionBulkActionRequest,
  ExceptionCountsQuery,
  ExceptionsQuery,
} from '../contracts/planning.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ExceptionsService } from './exceptions.service.js';
import { PLANNING_MODULE } from './plan-store.js';

/** PHASE8_CONTRACT §5 / §11.4 — missed / pending work, manager actions, carry-forward history. */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequiresModule(PLANNING_MODULE)
export class ExceptionsController {
  constructor(private readonly s: ExceptionsService) {}

  @Get('exceptions')
  @RequireAnyPermission(PERM.exceptionView, PERM.exceptionAction)
  @ApiOperation({ summary: 'Missed / pending / absence / present-no-visit exceptions in my scope (or owned by me)' })
  @ApiZodQuery(ExceptionsQuery)
  @ApiEnvelope('ExceptionList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(ExceptionsQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('exceptions/counts')
  @RequireAnyPermission(PERM.exceptionView, PERM.exceptionAction)
  @ApiOperation({ summary: 'Exception counts per kind in my scope (+ owned by me), optionally for one status' })
  @ApiZodQuery(ExceptionCountsQuery)
  @ApiEnvelope('ExceptionCounts')
  counts(@Auth() auth: AuthContext, @Query() query: unknown) {
    return this.s.counts(auth, parseOrThrow(ExceptionCountsQuery, query).status ?? 'OPEN');
  }

  @Get('carry-forwards')
  @RequireAnyPermission(PERM.exceptionView, PERM.exceptionAction, PERM.planView)
  @ApiOperation({ summary: 'Carry-forward / reschedule / reassign history (original → new day / employee)' })
  @ApiZodQuery(CarryForwardsQuery)
  @ApiEnvelope('CarryForwardRecordList', { paginated: true })
  async carryForwards(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(CarryForwardsQuery, query);
    const r = await this.s.carryForwards(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('carry-forwards/:id/reassign')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.exceptionAction)
  @ApiOperation({
    summary:
      'Reassign a carry-forward still waiting for a plan (new record in the chain, old one closed; approval rules as REASSIGN). 409 NOT_WAITING / APPROVAL_PENDING',
  })
  @ApiZodBody('CarryForwardReassignRequest')
  @ApiEnvelope('CarryForwardRecordRow')
  reassignWaiting(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.reassignWaiting(auth, uuidParam(id), parseOrThrow(CarryForwardReassignRequest, body));
  }

  @Post('exceptions/bulk-actions')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.exceptionAction)
  @ApiOperation({ summary: 'One action on many exceptions; one result per exception (others go on when one fails)' })
  @ApiZodBody('ExceptionBulkActionRequest')
  @ApiEnvelope('ExceptionBulkActionResult')
  bulk(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.bulk(auth, parseOrThrow(ExceptionBulkActionRequest, body));
  }

  @Get('exceptions/:id')
  @RequireAnyPermission(PERM.exceptionView, PERM.exceptionAction)
  @ApiOperation({ summary: 'Exception with its actions and the carry-forward chain of the work' })
  @ApiEnvelope('ExceptionDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.detail(auth, uuidParam(id));
  }

  @Post('exceptions/:id/actions')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.exceptionAction)
  @ApiOperation({ summary: 'Reschedule / reassign / carry forward / cancel / escalate / close an exception' })
  @ApiZodBody('ExceptionActionRequest')
  @ApiEnvelope('ExceptionDetail')
  act(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.act(auth, uuidParam(id), parseOrThrow(ExceptionActionRequest, body));
  }
}

/** Manager on the phone (BUILD_GUIDE N: reassign / reschedule / carry-forward from the app). Online only. */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/exceptions')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(PLANNING_MODULE)
export class MobileExceptionsController {
  constructor(private readonly s: ExceptionsService) {}

  @Get()
  @ApiOperation({ summary: "My team's open exceptions (exception.record.view | action)" })
  @ApiZodQuery(ExceptionsQuery)
  @ApiEnvelope('ExceptionList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, [PERM.exceptionView, PERM.exceptionAction]);
    const q = parseOrThrow(ExceptionsQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Exception with actions and carry-forward chain' })
  @ApiEnvelope('ExceptionDetail')
  async detail(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    assertAnyHeld(req, [PERM.exceptionView, PERM.exceptionAction]);
    return this.s.detail(auth, uuidParam(id));
  }

  @Post(':id/actions')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({ summary: 'Reschedule / reassign / carry forward / cancel / escalate (exception.record.action)' })
  @ApiZodBody('ExceptionActionRequest')
  @ApiEnvelope('ExceptionDetail')
  async act(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, [PERM.exceptionAction]);
    return this.s.act(auth, uuidParam(id), parseOrThrow(ExceptionActionRequest, body));
  }
}
