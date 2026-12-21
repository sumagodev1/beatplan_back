import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  CalendarCreateRequest,
  CalendarDaysQuery,
  CalendarUpdateRequest,
  EmployeeCalendarPutRequest,
  HolidayCreateRequest,
  HolidaysQuery,
  HolidayUpdateRequest,
  OrgModuleUpdateRequest,
  OrgProfileUpdateRequest,
  OrgSettingsUpdateRequest,
  ShiftCreateRequest,
  ShiftUpdateRequest,
  VersionedReasonBody,
  WeeklyOffsPutRequest,
} from '../contracts/org-setup.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ACTIVE_SUBSCRIPTION } from '../saas/module-keys.js';
import { OrgSetupService } from './org-setup.service.js';
import { OrgModulesService } from './org-modules.service.js';
import { AppError } from '../common/errors/app-error.js';

const CAL_READ = [PERM.calendarView, PERM.calendarManage] as const;
/** A module key path parameter (catalogue keys: lower-case letters, digits, _) → 404 otherwise. */
const moduleKeyParam = (key: string) => {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) throw new AppError('NOT_FOUND', 'Module not found');
  return key;
};

/** PHASE7_CONTRACT §1 / §11.1 — organization settings, calendars, shifts, weekly offs, holidays (core, no module). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class OrgSetupController {
  constructor(
    private readonly s: OrgSetupService,
    private readonly modulesSvc: OrgModulesService,
  ) {}

  @Get('org-settings')
  @RequireAnyPermission(PERM.orgProfileView, PERM.orgProfileManage)
  @ApiOperation({ summary: 'Organization settings (localisation, units, working week, privacy text, planning, IDs)' })
  @ApiEnvelope('OrgSettings')
  settings(@Auth() auth: AuthContext) {
    return this.s.getSettings(auth);
  }

  @Patch('org-settings')
  @RequirePermissions(PERM.orgProfileManage)
  @ApiOperation({ summary: 'Update settings (partial; version + reason; bumps config_version)' })
  @ApiZodBody('OrgSettingsUpdateRequest')
  @ApiEnvelope('OrgSettings')
  updateSettings(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.updateSettings(auth, parseOrThrow(OrgSettingsUpdateRequest, body));
  }

  @Get('org-settings/display')
  @AuthenticatedOnly()
  @ApiOperation({
    summary:
      'Display formats of the organization for every signed-in web user (date / time format, time zone, currency, ' +
      'locale, distance unit, week start) — no permission needed (§11.9, UI review M7)',
  })
  @ApiEnvelope('OrgDisplaySettings')
  display(@Auth() auth: AuthContext) {
    return this.s.displaySettings(auth);
  }

  @Get('org-settings/next-codes')
  @RequireAnyPermission(PERM.orgProfileView, PERM.orgProfileManage)
  @ApiOperation({ summary: 'Next employee / customer / beat codes from the saved patterns (preview, nothing used)' })
  @ApiEnvelope('OrgNextCodes')
  nextCodes(@Auth() auth: AuthContext) {
    return this.s.nextCodes(auth);
  }

  // ── module settings (I.2, OA-25) ──
  @Get('modules')
  @RequireAnyPermission(PERM.orgModuleManage, PERM.orgProfileView)
  @ApiOperation({
    summary:
      'Modules of the catalogue with the subscription flag, the organization switch, the effect and the ' +
      'module-specific settings (organization policy of the module sections)',
  })
  @ApiEnvelope('OrgModules')
  modules(@Auth() auth: AuthContext) {
    return this.modulesSvc.list(auth);
  }

  @Patch('modules/:key')
  @RequirePermissions(PERM.orgModuleManage)
  @ApiOperation({
    summary:
      'Switch a module of the subscription on / off (data kept; audit with reason; bumps config_version) and / or ' +
      'change its settings (+ org.policy.manage). 403 MODULE_NOT_ENABLED outside the subscription; 409 VERSION_CONFLICT',
  })
  @ApiZodBody('OrgModuleUpdateRequest')
  @ApiEnvelope('OrgModule')
  updateModule(@Auth() auth: AuthContext, @Param('key') key: string, @Body() body: unknown) {
    return this.modulesSvc.update(auth, moduleKeyParam(key), parseOrThrow(OrgModuleUpdateRequest, body));
  }

  @Get('org-profile')
  @RequireAnyPermission(PERM.orgProfileView, PERM.orgProfileManage)
  @ApiOperation({
    summary: 'Organization profile (name, legal name, address, contact, tax ID, website; branding read-only)',
  })
  @ApiEnvelope('OrgProfile')
  profile(@Auth() auth: AuthContext) {
    return this.s.getProfile(auth);
  }

  @Patch('org-profile')
  @RequirePermissions(PERM.orgProfileManage)
  @ApiOperation({
    summary: 'Update the organization profile (partial; version + reason; audited; bumps config_version)',
  })
  @ApiZodBody('OrgProfileUpdateRequest')
  @ApiEnvelope('OrgProfile')
  updateProfile(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.updateProfile(auth, parseOrThrow(OrgProfileUpdateRequest, body));
  }

  // ── calendars ──
  @Get('calendars')
  @RequireAnyPermission(...CAL_READ)
  @ApiOperation({ summary: 'Calendars with shifts and weekly offs (default first)' })
  @ApiEnvelope('CalendarList')
  calendars(@Auth() auth: AuthContext) {
    return this.s.calendars(auth);
  }

  @Post('calendars')
  @RequirePermissions(PERM.calendarManage)
  @ApiOperation({ summary: 'Create a calendar (code unique; isDefault clears the previous default)' })
  @ApiZodBody('CalendarCreateRequest')
  @ApiEnvelope('Calendar')
  createCalendar(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.createCalendar(auth, parseOrThrow(CalendarCreateRequest, body));
  }

  @Get('calendars/:id')
  @RequireAnyPermission(...CAL_READ)
  @ApiEnvelope('Calendar')
  calendar(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.calendar(auth, uuidParam(id));
  }

  @Patch('calendars/:id')
  @RequirePermissions(PERM.calendarManage)
  @ApiOperation({ summary: 'Update name / labels / active, or make default (409 DEFAULT_CALENDAR on deactivating it)' })
  @ApiZodBody('CalendarUpdateRequest')
  @ApiEnvelope('Calendar')
  updateCalendar(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.updateCalendar(auth, uuidParam(id), parseOrThrow(CalendarUpdateRequest, body));
  }

  @Delete('calendars/:id')
  @RequirePermissions(PERM.calendarManage)
  @ApiOperation({
    summary: 'Soft-delete (409 DEFAULT_CALENDAR / CALENDAR_IN_USE when employees use it today or later)',
  })
  @ApiZodBody('VersionedReasonBody')
  deleteCalendar(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.deleteCalendar(auth, uuidParam(id), parseOrThrow(VersionedReasonBody, body));
  }

  @Put('calendars/:id/weekly-offs')
  @RequirePermissions(PERM.calendarManage)
  @ApiOperation({ summary: 'Replace the weekly offs (weekday + weeks of the month; calendar version + reason)' })
  @ApiZodBody('WeeklyOffsPutRequest')
  @ApiEnvelope('Calendar')
  weeklyOffs(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.putWeeklyOffs(auth, uuidParam(id), parseOrThrow(WeeklyOffsPutRequest, body));
  }

  @Get('calendars/:id/days')
  @RequireAnyPermission(...CAL_READ)
  @ApiOperation({ summary: 'Working-day resolution from..to (≤ 366 days): weekly off + holidays per day' })
  @ApiQuery({ name: 'from', required: true })
  @ApiQuery({ name: 'to', required: true })
  @ApiQuery({ name: 'territoryNodeId', required: false })
  @ApiEnvelope('CalendarDayList')
  days(@Auth() auth: AuthContext, @Param('id') id: string, @Query() q: unknown) {
    return this.s.days(auth, uuidParam(id), parseOrThrow(CalendarDaysQuery, q));
  }

  // ── shifts ──
  @Post('calendars/:id/shifts')
  @RequirePermissions(PERM.calendarManage)
  @ApiOperation({ summary: 'Add a shift (end before start = crosses midnight; the first shift is the default)' })
  @ApiZodBody('ShiftCreateRequest')
  @ApiEnvelope('Shift')
  createShift(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.createShift(auth, uuidParam(id), parseOrThrow(ShiftCreateRequest, body));
  }

  @Patch('calendars/:id/shifts/:shiftId')
  @RequirePermissions(PERM.calendarManage)
  @ApiZodBody('ShiftUpdateRequest')
  @ApiEnvelope('Shift')
  updateShift(
    @Auth() auth: AuthContext,
    @Param('id') id: string,
    @Param('shiftId') sid: string,
    @Body() body: unknown,
  ) {
    return this.s.updateShift(auth, uuidParam(id), uuidParam(sid), parseOrThrow(ShiftUpdateRequest, body));
  }

  @Delete('calendars/:id/shifts/:shiftId')
  @RequirePermissions(PERM.calendarManage)
  @ApiOperation({ summary: 'Soft-delete a shift (409 DEFAULT_SHIFT for the default one)' })
  @ApiZodBody('VersionedReasonBody')
  deleteShift(
    @Auth() auth: AuthContext,
    @Param('id') id: string,
    @Param('shiftId') sid: string,
    @Body() body: unknown,
  ) {
    return this.s.deleteShift(auth, uuidParam(id), uuidParam(sid), parseOrThrow(VersionedReasonBody, body));
  }

  // ── holidays ──
  @Get('holidays')
  @RequireAnyPermission(...CAL_READ)
  @ApiOperation({ summary: 'Holidays from..to (default: this year; ≤ 3 years); calendarId includes organization-wide' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'calendarId', required: false })
  @ApiQuery({ name: 'territoryNodeId', required: false })
  @ApiQuery({ name: 'typeCode', required: false })
  @ApiEnvelope('HolidayList')
  holidays(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.s.holidays(auth, parseOrThrow(HolidaysQuery, q));
  }

  @Post('holidays')
  @RequirePermissions(PERM.calendarManage)
  @ApiOperation({
    summary: 'Add a holiday (type = master holiday_type; 409 DUPLICATE for the same date + name + scope)',
  })
  @ApiZodBody('HolidayCreateRequest')
  @ApiEnvelope('Holiday')
  createHoliday(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.createHoliday(auth, parseOrThrow(HolidayCreateRequest, body));
  }

  @Patch('holidays/:id')
  @RequirePermissions(PERM.calendarManage)
  @ApiZodBody('HolidayUpdateRequest')
  @ApiEnvelope('Holiday')
  updateHoliday(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.updateHoliday(auth, uuidParam(id), parseOrThrow(HolidayUpdateRequest, body));
  }

  @Delete('holidays/:id')
  @RequirePermissions(PERM.calendarManage)
  @ApiZodBody('VersionedReasonBody')
  deleteHoliday(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.deleteHoliday(auth, uuidParam(id), parseOrThrow(VersionedReasonBody, body));
  }

  // ── employee calendar ──
  @Get('employees/:userId/calendar')
  @RequireAnyPermission(PERM.employeeView, ...CAL_READ)
  @ApiOperation({ summary: "The employee's calendar today (override or default) and the override history" })
  @ApiEnvelope('EmployeeCalendarView')
  employeeCalendar(@Auth() auth: AuthContext, @Param('userId') userId: string) {
    return this.s.employeeCalendar(auth, uuidParam(userId));
  }

  @Put('employees/:userId/calendar')
  @RequirePermissions(PERM.calendarManage)
  @ApiOperation({ summary: 'Set the calendar from a day (today or later; null = organization default)' })
  @ApiZodBody('EmployeeCalendarPutRequest')
  @ApiEnvelope('EmployeeCalendarView')
  putEmployeeCalendar(@Auth() auth: AuthContext, @Param('userId') userId: string, @Body() body: unknown) {
    return this.s.putEmployeeCalendar(auth, uuidParam(userId), parseOrThrow(EmployeeCalendarPutRequest, body));
  }
}
