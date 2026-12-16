import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  BeatAssignRequest,
  BeatChange,
  BeatCreateRequest,
  BeatCustomersRequest,
  BeatsQuery,
  BeatUnassignRequest,
  BeatUpdateRequest,
  MobileBeatsQuery,
} from '../contracts/beats.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { assertAnyHeld } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { BeatsService } from './beats.service.js';
import { MobileBeatsService } from './mobile-beats.service.js';

const MODULE = 'beat_planning';

/** PHASE7_CONTRACT §5 / §11.6 — beats (module beat_planning). Changes carry version + reason; impact + confirmImpact. */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/beats')
@SkipDevice()
@RequiresModule(MODULE)
export class BeatsController {
  constructor(private readonly s: BeatsService) {}

  @Get()
  @RequirePermissions(PERM.beatView)
  @ApiOperation({ summary: 'Beats in the caller’s scope (assignee visible; TERRITORY_SUBTREE: territory node too)' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('BeatList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(BeatsQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.beatManage)
  @ApiOperation({ summary: 'Create a beat (code generated when empty; optional ordered customers)' })
  @ApiZodBody('BeatCreateRequest')
  @ApiEnvelope('BeatDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.create(auth, parseOrThrow(BeatCreateRequest, body));
  }

  @Get(':id')
  @RequirePermissions(PERM.beatView)
  @ApiOperation({ summary: 'Beat with its ordered customers, assignments (all) and history' })
  @ApiEnvelope('BeatDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.detail(auth, uuidParam(id));
  }

  @Get(':id/history')
  @RequirePermissions(PERM.beatView)
  @ApiOperation({ summary: 'Append-only change history of a beat (newest first)' })
  history(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.history(auth, uuidParam(id));
  }

  @Post(':id/impact')
  @HttpCode(200)
  @RequireAnyPermission(PERM.beatManage, PERM.beatAssign)
  @ApiOperation({
    summary: 'Impact preview of a change (UPDATE / SEQUENCE / ASSIGN / UNASSIGN / DEACTIVATE); nothing written',
  })
  @ApiZodBody('BeatChange')
  @ApiEnvelope('BeatImpact')
  impact(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.impact(auth, uuidParam(id), parseOrThrow(BeatChange, body));
  }

  @Patch(':id')
  @RequirePermissions(PERM.beatManage)
  @ApiOperation({
    summary: 'Update fields (active=false deactivates); 409 IMPACT_CONFIRMATION_REQUIRED without confirmImpact',
  })
  @ApiZodBody('BeatUpdateRequest')
  @ApiEnvelope('BeatDetail')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.update(auth, uuidParam(id), parseOrThrow(BeatUpdateRequest, body));
  }

  @Put(':id/customers')
  @RequirePermissions(PERM.beatManage)
  @ApiOperation({ summary: 'Replace the ordered customer list (sequence = position)' })
  @ApiZodBody('BeatCustomersRequest')
  @ApiEnvelope('BeatDetail')
  setCustomers(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.setCustomers(auth, uuidParam(id), parseOrThrow(BeatCustomersRequest, body));
  }

  @Post(':id/assignments')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.beatAssign)
  @ApiOperation({ summary: 'Assign the beat to an employee or a team from a date (no overlap for the same target)' })
  @ApiZodBody('BeatAssignRequest')
  @ApiEnvelope('BeatDetail')
  assign(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.assign(auth, uuidParam(id), parseOrThrow(BeatAssignRequest, body));
  }

  @Post(':id/assignments/:assignmentId/end')
  @HttpCode(200)
  @RequirePermissions(PERM.beatAssign)
  @ApiOperation({ summary: 'End an assignment on a day (a future one is cancelled)' })
  @ApiZodBody('BeatUnassignRequest')
  @ApiEnvelope('BeatDetail')
  unassign(
    @Auth() auth: AuthContext,
    @Param('id') id: string,
    @Param('assignmentId') assignmentId: string,
    @Body() body: unknown,
  ) {
    return this.s.unassign(auth, uuidParam(id), uuidParam(assignmentId), parseOrThrow(BeatUnassignRequest, body));
  }
}

/** GET /mobile/beats?date= — the signed-in employee's beats (same records as the `beats` pull dataset). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/beats')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(MODULE)
export class MobileBeatsController {
  constructor(
    private readonly s: MobileBeatsService,
    private readonly gates: GatesService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'My beats assigned on `date` (default today), customers in sequence order' })
  @ApiQuery({ name: 'date', required: false })
  @ApiEnvelope('MobileBeats')
  async mine(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.beats));
    return this.s.mine(auth, parseOrThrow(MobileBeatsQuery, query).date);
  }
}
