import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  LeaveBalanceAdjustRequest,
  LeaveBalancesQuery,
  LeaveCalendarQuery,
  LeaveCancelRequest,
  LeaveDecisionRequest,
  LeaveLedgerQuery,
  LeavePreviewQuery,
  LeaveRequestCreate,
  LeaveRequestsQuery,
} from '../contracts/leave.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { LeaveAdminService } from './leave-admin.service.js';
import { LEAVE_MODULE, LeaveService } from './leave.service.js';

const INSUFFICIENT =
  '409 INSUFFICIENT_BALANCE { available, requested, year, yearStartMonth, expected?, parts?, reason? YEAR_NOT_OPENED } / CONFLICT OVERLAPPING_LEAVE; 400 NO_WORKING_DAYS, BEFORE_START, OUTSIDE_WINDOW, HALF_DAY_NOT_ALLOWED, DOCUMENT_REQUIRED';

/** PHASE9_CONTRACT §4 — the phone's leave (apply / withdraw also offline as sync entity leave_request). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/leave')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(LEAVE_MODULE)
export class MobileLeaveController {
  constructor(
    private readonly leave: LeaveService,
    private readonly admin: LeaveAdminService,
    private readonly gates: GatesService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'My leave: balances of the current leave year, my requests (12 months + pending), leave types, policy',
  })
  @ApiEnvelope('MobileLeave')
  async mine(@Auth() auth: AuthContext, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.leave));
    return this.admin.mine(auth);
  }

  @Get('preview')
  @ApiOperation({ summary: 'Working days, balance after approval and planned visits of a leave before applying' })
  @ApiZodQuery(LeavePreviewQuery)
  @ApiEnvelope('LeavePreview')
  async preview(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.leave));
    return this.admin.preview(auth, parseOrThrow(LeavePreviewQuery, q));
  }

  @Post('requests')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({ summary: `Apply for leave. ${INSUFFICIENT}` })
  @ApiZodBody('LeaveRequestCreate')
  @ApiEnvelope('LeaveRequestRow')
  async request(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.leave));
    return this.leave.create(auth, parseOrThrow(LeaveRequestCreate, body));
  }

  @Post('requests/:id/cancel')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({ summary: 'Withdraw my pending leave, or cancel approved leave before it starts (403 LEAVE_STARTED)' })
  @ApiZodBody('LeaveCancelRequest')
  @ApiEnvelope('LeaveRequestRow')
  async cancel(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.leave));
    return this.leave.cancel(auth, uuidParam(id), parseOrThrow(LeaveCancelRequest, body));
  }
}

/** An employee's own leave on the web, like `me/attendance`: no manager rights, no parameters. */
@ApiTags('leave')
@ApiBearerAuth()
@Controller('me/leave')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule(LEAVE_MODULE)
@RequireAnyPermission(PERM.leaveRequestCreate, PERM.attendanceMark)
export class MyLeaveController {
  constructor(private readonly admin: LeaveAdminService) {}

  @Get()
  @ApiOperation({
    summary:
      'My leave (web): balances of the current leave year, my requests (12 months + pending), leave types, policy. ' +
      'Apply / preview / cancel: /admin/leave/…',
  })
  @ApiEnvelope('MobileLeave')
  mine(@Auth() auth: AuthContext) {
    return this.admin.mine(auth);
  }
}

/** PHASE9_CONTRACT §4 — web: requests, decisions, calendar, balances, ledger. */
@ApiTags('leave')
@ApiBearerAuth()
@Controller('admin/leave')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule(LEAVE_MODULE)
export class LeaveAdminController {
  constructor(
    private readonly leave: LeaveService,
    private readonly admin: LeaveAdminService,
  ) {}

  @Get('requests')
  @RequireAnyPermission(PERM.leaveRequestApprove, PERM.attendanceView, PERM.leaveBalanceManage, PERM.leaveRequestCreate)
  @ApiOperation({ summary: 'Leave requests of the people in my scope (and mine)' })
  @ApiZodQuery(LeaveRequestsQuery)
  @ApiEnvelope('LeaveRequestRow', { paginated: true, array: true })
  list(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.list(auth, parseOrThrow(LeaveRequestsQuery, q));
  }

  @Get('preview')
  @RequirePermissions(PERM.leaveRequestCreate)
  @ApiOperation({
    summary: 'My own leave quote before applying on the web: working days, balance after approval, planned visits',
  })
  @ApiZodQuery(LeavePreviewQuery)
  @ApiEnvelope('LeavePreview')
  preview(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.preview(auth, parseOrThrow(LeavePreviewQuery, q));
  }

  @Post('requests')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.leaveRequestCreate)
  @ApiOperation({ summary: `Apply for my own leave (web). ${INSUFFICIENT}` })
  @ApiZodBody('LeaveRequestCreate')
  @ApiEnvelope('LeaveRequestRow')
  request(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.leave.create(auth, parseOrThrow(LeaveRequestCreate, body));
  }

  @Post('requests/:id/decision')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.leaveRequestApprove)
  @ApiOperation({
    summary:
      'Decide a leave request no approval rule routes (409 APPROVAL_PENDING while it waits in the approvals inbox; 403 SELF_APPROVAL_FORBIDDEN)',
  })
  @ApiZodBody('LeaveDecisionRequest')
  @ApiEnvelope('LeaveRequestRow')
  decide(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.leave.decide(auth, uuidParam(id), parseOrThrow(LeaveDecisionRequest, body));
  }

  @Post('requests/:id/cancel')
  @HttpCode(200)
  @Idempotent()
  @RequireAnyPermission(PERM.leaveRequestCreate, PERM.leaveRequestApprove)
  @ApiOperation({
    summary:
      'Withdraw my pending leave / cancel approved leave (own before it starts; leave.request.approve in scope at any time)',
  })
  @ApiZodBody('LeaveCancelRequest')
  @ApiEnvelope('LeaveRequestRow')
  cancel(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.leave.cancel(
      auth,
      uuidParam(id),
      parseOrThrow(LeaveCancelRequest, body),
      authzOf(req).permissions.has(PERM.leaveRequestApprove),
    );
  }

  @Get('calendar')
  @RequireAnyPermission(PERM.leaveRequestApprove, PERM.attendanceView, PERM.leaveBalanceManage)
  @ApiOperation({ summary: 'Leave calendar (≤ 62 days) of the people in my scope' })
  @ApiZodQuery(LeaveCalendarQuery)
  @ApiEnvelope('LeaveCalendarRow', { array: true })
  calendar(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.calendar(auth, parseOrThrow(LeaveCalendarQuery, q));
  }

  @Get('balances')
  @RequireAnyPermission(PERM.leaveRequestApprove, PERM.leaveBalanceManage, PERM.attendanceView)
  @ApiOperation({ summary: 'Leave balances (one row per employee × active leave type), paged by employee' })
  @ApiZodQuery(LeaveBalancesQuery)
  @ApiEnvelope('LeaveBalanceRow', { paginated: true, array: true })
  balances(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.balances(auth, parseOrThrow(LeaveBalancesQuery, q));
  }

  @Post('balances/adjust')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.leaveBalanceManage)
  @ApiOperation({ summary: 'Adjust a leave balance (+/− days, reason; ledger ADJUST, audited)' })
  @ApiZodBody('LeaveBalanceAdjustRequest')
  @ApiEnvelope('LeaveBalanceRow')
  adjust(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.admin.adjust(auth, parseOrThrow(LeaveBalanceAdjustRequest, body));
  }

  @Get('ledger')
  @RequireAnyPermission(PERM.leaveRequestApprove, PERM.leaveBalanceManage, PERM.attendanceView)
  @ApiOperation({
    summary: 'Leave ledger of one employee (accruals, use, restores, adjustments, carry-forward, lapse)',
  })
  @ApiZodQuery(LeaveLedgerQuery)
  @ApiEnvelope('LeaveLedgerEntry', { array: true })
  ledger(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.ledgerOf(auth, parseOrThrow(LeaveLedgerQuery, q));
  }
}
