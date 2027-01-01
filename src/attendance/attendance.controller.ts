import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  AttendanceCorrectionAdminCreate,
  AttendanceCorrectionCreate,
  AttendanceExportRequest,
  AttendanceHistoryQuery,
  AttendanceRegisterQuery,
  AttendanceTeamTodayQuery,
  CorrectionCancelRequest,
  CorrectionDecisionRequest,
  CorrectionListQuery,
  DaySummaryQuery,
  MyAttendanceQuery,
} from '../contracts/attendance.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, assertHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { AttendanceAdminService } from './attendance-admin.service.js';
import { ATTENDANCE_MODULE } from './attendance-context.js';
import { AttendanceCorrectionsService } from './attendance-corrections.service.js';
import { AttendanceService } from './attendance.service.js';

/** PHASE9_CONTRACT §3.3 / §3.4 — the phone's attendance reads and corrections (check-in / out go through sync). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/attendance')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(ATTENDANCE_MODULE)
export class MobileAttendanceController {
  constructor(
    private readonly s: AttendanceService,
    private readonly corrections: AttendanceCorrectionsService,
    private readonly gates: GatesService,
  ) {}

  @Get('today')
  @ApiOperation({
    summary: 'Today: my attendance day, shift, effective attendance policy, geofence anchors, non-working day',
  })
  @ApiEnvelope('MobileAttendanceToday')
  async today(@Auth() auth: AuthContext, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.attendance));
    return this.s.today(auth);
  }

  @Get('day-summary')
  @ApiOperation({
    summary: 'Summary of my day shown before check-out (visits, exceptions; tasks / distance / expenses later)',
  })
  @ApiZodQuery(DaySummaryQuery)
  @ApiEnvelope('DaySummary')
  async daySummary(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.attendance));
    return this.s.daySummary(auth, parseOrThrow(DaySummaryQuery, q).date);
  }

  @Get('history')
  @ApiOperation({ summary: 'My attendance days of a month (YYYY-MM)' })
  @ApiZodQuery(AttendanceHistoryQuery)
  @ApiEnvelope('AttendanceRecord', { array: true })
  async history(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.attendance));
    return this.s.history(auth, parseOrThrow(AttendanceHistoryQuery, q).month);
  }

  @Post('corrections')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({
    summary:
      'Request a correction of my attendance (online; offline = sync entity attendance_correction). 400 FUTURE_DAY / OUTSIDE_WINDOW / REMARK_REQUIRED; 409 CORRECTION_PENDING',
  })
  @ApiZodBody('AttendanceCorrectionCreate')
  @ApiEnvelope('AttendanceCorrectionRow')
  async request(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.attendanceCorrection));
    return this.corrections.create(auth, parseOrThrow(AttendanceCorrectionCreate, body));
  }

  @Get('corrections')
  @ApiOperation({ summary: 'My correction requests (latest 100)' })
  @ApiEnvelope('AttendanceCorrectionRow', { array: true })
  async mine(@Auth() auth: AuthContext, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.attendanceCorrection));
    return this.corrections.mine(auth);
  }

  @Post('corrections/:id/cancel')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({ summary: 'Withdraw my pending correction' })
  @ApiZodBody('CorrectionCancelRequest')
  @ApiEnvelope('AttendanceCorrectionRow')
  async cancel(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.attendanceCorrection));
    return this.corrections.cancel(auth, uuidParam(id), parseOrThrow(CorrectionCancelRequest, body));
  }
}

/** PHASE9_CONTRACT §3.4 / §3.5 — web: register, team today, day detail, corrections, export. */
@ApiTags('attendance')
@ApiBearerAuth()
@Controller('admin/attendance')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule(ATTENDANCE_MODULE)
export class AttendanceAdminController {
  constructor(
    private readonly s: AttendanceAdminService,
    private readonly corrections: AttendanceCorrectionsService,
  ) {}

  @Get('register')
  @RequirePermissions(PERM.attendanceView)
  @ApiOperation({ summary: 'Attendance register (≤ 31 days) of the people in my scope, paged by employee' })
  @ApiZodQuery(AttendanceRegisterQuery)
  @ApiEnvelope('AttendanceRegisterRow', { paginated: true, array: true })
  register(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.s.register(auth, parseOrThrow(AttendanceRegisterQuery, q));
  }

  @Get('today')
  @RequirePermissions(PERM.attendanceView)
  @ApiOperation({ summary: 'Team attendance today: counts by state + people (scope)' })
  @ApiZodQuery(AttendanceTeamTodayQuery)
  @ApiEnvelope('AttendanceTeamToday')
  today(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.s.teamToday(auth, parseOrThrow(AttendanceTeamTodayQuery, q));
  }

  @Get('days/:id')
  @RequirePermissions(PERM.attendanceView)
  @ApiOperation({ summary: 'One attendance day with its events, corrections, selfie and visits (read is audited)' })
  @ApiEnvelope('AttendanceDayDetail')
  day(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.dayDetail(auth, uuidParam(id));
  }

  @Post('exports')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.attendanceView)
  @RequiresModule('data_export')
  @ApiOperation({
    summary: 'Attendance / payroll export (CSV) of the people in my scope; download via /files/:id/presign-download',
  })
  @ApiZodBody('AttendanceExportRequest')
  @ApiEnvelope('ExportJobView')
  export(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.exportCsv(auth, parseOrThrow(AttendanceExportRequest, body));
  }

  @Get('corrections')
  @RequireAnyPermission(PERM.attCorrectionApprove, PERM.attendanceView, PERM.attCorrectionRequest)
  @ApiOperation({
    summary:
      'Correction requests of the people in my scope (att.correction.approve or att.record.view); with att.correction.request alone only my own requests, 403 for the `userId` of another person',
  })
  @ApiZodQuery(CorrectionListQuery)
  @ApiEnvelope('AttendanceCorrectionRow', { paginated: true, array: true })
  list(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    const query = parseOrThrow(CorrectionListQuery, q);
    const team = [PERM.attCorrectionApprove, PERM.attendanceView];
    // P11-B212: a requester without a team permission reads their own requests, as on the phone
    if (query.userId && query.userId !== auth.userId) assertAnyHeld(req, team);
    const held = authzOf(req).permissions;
    return this.corrections.list(auth, query, !team.some((k) => held.has(k)));
  }

  @Post('corrections')
  @HttpCode(200)
  @Idempotent()
  @RequireAnyPermission(PERM.attCorrectionRequest, PERM.attCorrectionApprove)
  @ApiOperation({
    summary:
      'Request a correction of my own attendance (att.correction.request), or on behalf of a person in my att.correction.approve scope (`userId`)',
  })
  @ApiZodBody('AttendanceCorrectionAdminCreate')
  @ApiEnvelope('AttendanceCorrectionRow')
  request(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    const input = parseOrThrow(AttendanceCorrectionAdminCreate, body);
    assertHeld(
      req,
      !input.userId || input.userId === auth.userId ? PERM.attCorrectionRequest : PERM.attCorrectionApprove,
    );
    return this.corrections.create(auth, input);
  }

  @Post('corrections/:id/decision')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.attCorrectionApprove)
  @ApiOperation({
    summary:
      'Decide a correction no approval rule routes (409 APPROVAL_PENDING when it waits in the approvals inbox; 403 SELF_APPROVAL_FORBIDDEN)',
  })
  @ApiZodBody('CorrectionDecisionRequest')
  @ApiEnvelope('AttendanceCorrectionRow')
  decide(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.corrections.decide(auth, uuidParam(id), parseOrThrow(CorrectionDecisionRequest, body));
  }

  @Post('corrections/:id/cancel')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.attCorrectionRequest)
  @ApiOperation({ summary: 'Withdraw my own pending correction (web)' })
  @ApiZodBody('CorrectionCancelRequest')
  @ApiEnvelope('AttendanceCorrectionRow')
  cancel(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.corrections.cancel(auth, uuidParam(id), parseOrThrow(CorrectionCancelRequest, body));
  }
}

/**
 * Review M7 (§11.12): an employee's own attendance on the web (no `att.record.view` needed) — the days of a range with
 * shift / expected window (correction dialog defaults) and the detail of one own day.
 */
@ApiTags('attendance')
@ApiBearerAuth()
@Controller('me/attendance')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule(ATTENDANCE_MODULE)
@RequireAnyPermission(PERM.attendanceMark, PERM.attCorrectionRequest, PERM.attendanceView)
export class MyAttendanceController {
  constructor(private readonly s: AttendanceAdminService) {}

  @Get()
  @ApiOperation({ summary: 'My attendance days (≤ 31 days) with shift and expected window' })
  @ApiZodQuery(MyAttendanceQuery)
  @ApiEnvelope('MyAttendance')
  mine(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.s.myDays(auth, parseOrThrow(MyAttendanceQuery, q));
  }

  @Get('days/:id')
  @ApiOperation({ summary: 'One of my attendance days with events, corrections and selfie (read is audited)' })
  @ApiEnvelope('AttendanceDayDetail')
  day(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.dayDetail(auth, uuidParam(id), true);
  }
}
