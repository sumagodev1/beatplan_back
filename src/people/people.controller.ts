import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  CorrectionResolveRequest,
  EmployeeCreateRequest,
  EmployeeExitRequest,
  EmployeeTransferRequest,
  EmployeesQuery,
  EmployeeTerritoriesPutRequest,
  EmployeeUpdateRequest,
  TeamCreateRequest,
  TeamMembersRequest,
  TeamsQuery,
  TeamUpdateRequest,
} from '../contracts/people.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ACTIVE_SUBSCRIPTION } from '../saas/module-keys.js';
import { IsoDate } from '../contracts/common.js';
import { EmployeesService } from './employees.service.js';
import { TransferService } from './transfer.service.js';
import { TeamsService } from './teams.service.js';

/** PHASE7_CONTRACT §2 / §11.2 — employees (users + profile + territories + teams) and teams (core, no module). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class PeopleController {
  constructor(
    private readonly employees: EmployeesService,
    private readonly teams: TeamsService,
    private readonly moves: TransferService,
  ) {}

  @Get('employees')
  @RequirePermissions(PERM.employeeView)
  @ApiOperation({ summary: 'Employees in the caller’s employee.record.view scope (filters; paged)' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'departmentCode', required: false })
  @ApiQuery({ name: 'designationCode', required: false })
  @ApiQuery({ name: 'gradeCode', required: false })
  @ApiQuery({ name: 'teamId', required: false })
  @ApiQuery({
    name: 'territoryNodeId',
    required: false,
    description: 'Primary or additional territory in this subtree today',
  })
  @ApiQuery({ name: 'roleId', required: false })
  @ApiQuery({ name: 'correctionOpen', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('EmployeeList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(EmployeesQuery, query);
    const r = await this.employees.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  // Declared before `employees/:id` so the literal path wins.
  @Get('employees/next-code')
  @RequirePermissions(PERM.employeeCreate)
  @ApiOperation({ summary: 'Preview of the next automatic employee code (null when automatic IDs are off)' })
  @ApiEnvelope('NextEmployeeCode')
  nextCode(@Auth() auth: AuthContext) {
    return this.employees.peekCode(auth);
  }

  @Post('employees')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.employeeCreate)
  @ApiOperation({
    summary:
      'Create an employee: user (POST /admin/users rules) + profile + placement + territories + team + calendar in one ' +
      'transaction; employeeCode empty = automatic (org settings employeeId)',
  })
  @ApiZodBody('EmployeeCreateRequest')
  @ApiEnvelope('EmployeeDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    return this.employees.create(auth, parseOrThrow(EmployeeCreateRequest, body), authzOf(req).permissions);
  }

  @Get('employees/:id')
  @RequirePermissions(PERM.employeeView)
  @ApiEnvelope('EmployeeDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.employees.detail(auth, uuidParam(id));
  }

  @Patch('employees/:id')
  @RequirePermissions(PERM.employeeEdit)
  @ApiOperation({
    summary: 'Edit name, e-mail, profile and custom fields (users.version + reason). Status / roles: users API',
  })
  @ApiZodBody('EmployeeUpdateRequest')
  @ApiEnvelope('EmployeeDetail')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.employees.update(auth, uuidParam(id), parseOrThrow(EmployeeUpdateRequest, body));
  }

  @Get('employees/:id/territories')
  @RequirePermissions(PERM.employeeView)
  @ApiQuery({ name: 'history', required: false, description: 'true = closed rows too' })
  @ApiEnvelope('EmployeeTerritoriesView')
  territories(@Auth() auth: AuthContext, @Param('id') id: string, @Query('history') history?: string) {
    return this.employees.territories(auth, uuidParam(id), history === 'true');
  }

  @Put('employees/:id/territories')
  @RequirePermissions(PERM.employeeEdit, PERM.hierarchyAssign)
  @ApiOperation({
    summary:
      'Set primary + additional TERRITORY nodes from a day (hierarchy assignment rules; changed rows end the day before)',
  })
  @ApiZodBody('EmployeeTerritoriesPutRequest')
  @ApiEnvelope('EmployeeTerritoriesView')
  putTerritories(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.employees.putTerritories(auth, uuidParam(id), parseOrThrow(EmployeeTerritoriesPutRequest, body));
  }

  @Post('employees/:id/correction/resolve')
  @HttpCode(200)
  @RequirePermissions(PERM.employeeEdit)
  @ApiOperation({ summary: 'Close the employee’s open profile correction request (after fixing the data)' })
  @ApiZodBody('CorrectionResolveRequest')
  @ApiEnvelope('ProfileCorrection')
  resolveCorrection(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.employees.resolveCorrection(auth, uuidParam(id), parseOrThrow(CorrectionResolveRequest, body));
  }

  // ── transfer / exit wizards, history ──
  @Get('employees/:id/dependents')
  @RequirePermissions(PERM.employeeView)
  @ApiOperation({
    summary: 'Open work of the person per group (wizard step 1): counts, allowed modes, defaults, samples',
  })
  @ApiQuery({ name: 'effectiveFrom', required: false })
  @ApiEnvelope('EmployeeDependents')
  dependents(@Auth() auth: AuthContext, @Param('id') id: string, @Query('effectiveFrom') effectiveFrom?: string) {
    return this.moves.dependents(auth, uuidParam(id), effectiveFrom ? parseOrThrow(IsoDate, effectiveFrom) : undefined);
  }

  @Post('employees/:id/transfer/preview')
  @HttpCode(200)
  @RequirePermissions(PERM.employeeTransfer)
  @ApiOperation({ summary: 'Dry run of the transfer (same checks and result as commit; nothing saved)' })
  @ApiZodBody('EmployeeTransferRequest')
  @ApiEnvelope('EmployeeMoveResult')
  transferPreview(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.moves.transfer(
      auth,
      uuidParam(id),
      parseOrThrow(EmployeeTransferRequest, body),
      authzOf(req).permissions,
      true,
    );
  }

  @Post('employees/:id/transfer')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.employeeTransfer)
  @ApiOperation({
    summary:
      'Transfer: reporting position / territories (+ hierarchy.assignment.manage), team, calendar (+ org.calendar.manage) ' +
      'from effectiveFrom; open work handed over; pending approvals re-routed; history row. One transaction',
  })
  @ApiZodBody('EmployeeTransferRequest')
  @ApiEnvelope('EmployeeMoveResult')
  transfer(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.moves.transfer(
      auth,
      uuidParam(id),
      parseOrThrow(EmployeeTransferRequest, body),
      authzOf(req).permissions,
      false,
    );
  }

  @Post('employees/:id/exit/preview')
  @HttpCode(200)
  @RequirePermissions(PERM.employeeDeactivate)
  @ApiOperation({ summary: 'Dry run of deactivate / exit (nothing saved)' })
  @ApiZodBody('EmployeeExitRequest')
  @ApiEnvelope('EmployeeMoveResult')
  exitPreview(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.moves.exit(
      auth,
      uuidParam(id),
      parseOrThrow(EmployeeExitRequest, body),
      authzOf(req).permissions,
      true,
    );
  }

  @Post('employees/:id/exit')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.employeeDeactivate)
  @ApiOperation({
    summary:
      'Deactivate (INACTIVE) or exit (EXITED: placements / territories / teams end on the last working day, needs ' +
      'hierarchy.assignment.manage); work handed over, approvals re-routed, sessions (and devices: device.record.revoke) revoked',
  })
  @ApiZodBody('EmployeeExitRequest')
  @ApiEnvelope('EmployeeMoveResult')
  exit(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.moves.exit(
      auth,
      uuidParam(id),
      parseOrThrow(EmployeeExitRequest, body),
      authzOf(req).permissions,
      false,
    );
  }

  @Get('employees/:id/history')
  @RequirePermissions(PERM.employeeView)
  @ApiOperation({
    summary:
      'Status changes, transfers and exits (newest first); reason only with employee.record.edit or hierarchy.assignment.manage',
  })
  @ApiEnvelope('EmployeeHistory')
  history(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.moves.history(auth, uuidParam(id));
  }

  @Get('employees/:id/as-of')
  @RequirePermissions(PERM.employeeView)
  @ApiOperation({
    summary: 'Reporting position, territories, team and manager of the person on a given day (past reads)',
  })
  @ApiQuery({ name: 'date', required: true })
  @ApiEnvelope('EmployeeAsOf')
  asOf(@Auth() auth: AuthContext, @Param('id') id: string, @Query('date') date?: string) {
    return this.moves.asOf(auth, uuidParam(id), parseOrThrow(IsoDate, date));
  }

  @Get('employees/:id/role-history')
  @RequirePermissions(PERM.employeeView)
  @ApiOperation({
    summary:
      'Dated role grants of the person, newest first; who gave / took away each role and why only with ' +
      'role.record.view or employee.record.edit (else null)',
  })
  @ApiEnvelope('EmployeeRoleHistory')
  roleHistory(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.moves.roleHistory(auth, uuidParam(id));
  }

  // ── teams ──
  @Get('teams')
  @RequireAnyPermission(PERM.teamView, PERM.teamManage)
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'active', required: false })
  @ApiEnvelope('TeamList')
  teamList(@Auth() auth: AuthContext, @Query() query: unknown) {
    return this.teams.list(auth, parseOrThrow(TeamsQuery, query));
  }

  @Post('teams')
  @HttpCode(200)
  @RequirePermissions(PERM.teamManage)
  @ApiZodBody('TeamCreateRequest')
  @ApiEnvelope('Team')
  createTeam(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.teams.create(auth, parseOrThrow(TeamCreateRequest, body));
  }

  @Get('teams/:id')
  @RequireAnyPermission(PERM.teamView, PERM.teamManage)
  @ApiEnvelope('Team')
  team(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.teams.get(auth, uuidParam(id));
  }

  @Patch('teams/:id')
  @RequirePermissions(PERM.teamManage)
  @ApiOperation({ summary: 'Edit a team (version + reason); active=false ends today’s memberships' })
  @ApiZodBody('TeamUpdateRequest')
  @ApiEnvelope('Team')
  updateTeam(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.teams.update(auth, uuidParam(id), parseOrThrow(TeamUpdateRequest, body));
  }

  @Get('teams/:id/members')
  @RequireAnyPermission(PERM.teamView, PERM.teamManage)
  @ApiOperation({ summary: 'Members (in the caller’s employee.record.view scope); history=true includes ended rows' })
  @ApiQuery({ name: 'history', required: false })
  @ApiEnvelope('TeamMemberList')
  members(@Auth() auth: AuthContext, @Param('id') id: string, @Query('history') history?: string) {
    return this.teams.members(auth, uuidParam(id), history === 'true');
  }

  @Post('teams/:id/members')
  @HttpCode(200)
  @RequirePermissions(PERM.teamManage, PERM.employeeEdit)
  @ApiOperation({ summary: 'Add / remove members from a day (one primary team per person; ended rows kept)' })
  @ApiZodBody('TeamMembersRequest')
  members2(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.teams.setMembers(auth, uuidParam(id), parseOrThrow(TeamMembersRequest, body));
  }
}
