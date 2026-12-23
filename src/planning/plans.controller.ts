import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  MobileDayPlanCreateRequest,
  MobilePlansQuery,
  PeriodsGenerateRequest,
  PeriodsQuery,
  PlanChangeCancelRequest,
  PlanChangeDecisionRequest,
  PlanChangeRequestCreate,
  PlanChangeRequestsQuery,
  WorkPlanCreateRequest,
  PlanItemsAddRequest,
  PlanItemsRemoveRequest,
  PlanEditRequest,
  PlanItemsUpdateRequest,
  PlansQuery,
  PlanSequenceRequest,
  PlanItemsMoveRequest,
  PlanTransitionRequest,
  WorkPlanUpdateRequest,
} from '../contracts/planning.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ExceptionsService } from './exceptions.service.js';
import { PeriodsService } from './periods.service.js';
import { PlanChangesService } from './plan-changes.service.js';
import { PLANNING_MODULE } from './plan-store.js';
import { PlansService } from './plans.service.js';
import { OwnDayPlansService } from './own-day-plans.service.js';

/** PHASE8_CONTRACT §1 / §11.1 — planning periods (module beat_planning). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/planning/periods')
@SkipDevice()
@RequiresModule(PLANNING_MODULE)
export class PeriodsController {
  constructor(private readonly s: PeriodsService) {}

  @Get()
  @RequireAnyPermission(PERM.planView, PERM.targetView)
  @ApiOperation({ summary: 'Planning periods (MONTH / WEEK / DAY) by kind, range, status or containing day' })
  @ApiZodQuery(PeriodsQuery)
  @ApiEnvelope('PlanningPeriodList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(PeriodsQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('generate')
  @HttpCode(200)
  @RequireAnyPermission(PERM.planCreate, PERM.periodClose)
  @ApiOperation({
    summary: 'Create missing periods through a day (default: today + the organization planning horizon)',
  })
  @ApiZodBody('PeriodsGenerateRequest')
  @ApiEnvelope('PeriodsGenerateResult')
  generate(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.generate(auth, parseOrThrow(PeriodsGenerateRequest, body ?? {}));
  }
}

/** PHASE8_CONTRACT §2 / §11.1 — monthly / weekly / daily plans (module beat_planning). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/plans')
@SkipDevice()
@RequiresModule(PLANNING_MODULE)
export class PlansController {
  constructor(
    private readonly s: PlansService,
    private readonly changes: PlanChangesService,
    private readonly exceptions: ExceptionsService,
  ) {}

  @Get()
  @RequirePermissions(PERM.planView)
  @ApiOperation({ summary: 'Plans in the caller’s scope (owner / node visible), by kind, period, status, owner, node' })
  @ApiZodQuery(PlansQuery)
  @ApiEnvelope('WorkPlanList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    const q = parseOrThrow(PlansQuery, query);
    const r = await this.s.list(auth, q, authzOf(req));
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planCreate)
  @ApiOperation({ summary: 'Create a plan (employee WEEK / DAY, node MONTH); optional items or generation' })
  @ApiZodBody('WorkPlanCreateRequest')
  @ApiEnvelope('WorkPlanDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    return this.s.create(auth, authzOf(req), parseOrThrow(WorkPlanCreateRequest, body));
  }

  @Get('states')
  @RequirePermissions(PERM.planView)
  @ApiOperation({
    summary: 'States of the published plan workflow (filters / chips): code, labels, category, initial, terminal',
  })
  @ApiEnvelope('PlanStateList')
  states(@Auth() auth: AuthContext) {
    return this.s.states(auth);
  }

  @Get(':id')
  @RequirePermissions(PERM.planView)
  @ApiOperation({ summary: 'Plan with items, available actions, change requests and versions' })
  @ApiEnvelope('WorkPlanDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    return this.s.detail(auth, authzOf(req), uuidParam(id));
  }

  @Patch(':id')
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({ summary: 'Edit title / notes / custom fields of a draft plan' })
  @ApiZodBody('WorkPlanUpdateRequest')
  @ApiEnvelope('WorkPlanDetail')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.update(auth, authzOf(req), uuidParam(id), parseOrThrow(WorkPlanUpdateRequest, body));
  }

  @Post(':id/items')
  @HttpCode(200)
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({ summary: 'Add items to a draft plan (capacity / duplicates / period / customer checks)' })
  @ApiZodBody('PlanItemsAddRequest')
  @ApiEnvelope('WorkPlanDetail')
  addItems(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.addItems(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanItemsAddRequest, body));
  }

  @Patch(':id/items')
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({ summary: 'Change items of a draft plan' })
  @ApiZodBody('PlanItemsUpdateRequest')
  @ApiEnvelope('WorkPlanDetail')
  updateItems(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.updateItems(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanItemsUpdateRequest, body));
  }

  @Post(':id/items/remove')
  @HttpCode(200)
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({ summary: 'Remove items of a draft plan (kept in history; items with a visit cannot be removed)' })
  @ApiZodBody('PlanItemsRemoveRequest')
  @ApiEnvelope('WorkPlanDetail')
  removeItems(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.removeItems(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanItemsRemoveRequest, body));
  }

  @Post(':id/edit')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({
    summary: 'One all-or-nothing edit of a draft plan: remove, update, add, sequence; one version + reason (§11.9)',
  })
  @ApiZodBody('PlanEditRequest')
  @ApiEnvelope('WorkPlanDetail')
  edit(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.edit(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanEditRequest, body));
  }

  @Put(':id/sequence')
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({ summary: 'Bulk sequence of one day’s visits (every visit item of the day, in order)' })
  @ApiZodBody('PlanSequenceRequest')
  @ApiEnvelope('WorkPlanDetail')
  sequence(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.sequence(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanSequenceRequest, body));
  }

  @Post(':id/transitions')
  @HttpCode(200)
  @Idempotent()
  @RequireAnyPermission(PERM.planSubmit, PERM.planApprove, PERM.planPublish, PERM.planEdit, PERM.periodClose)
  @ApiOperation({
    summary:
      'Workflow action (submit, withdraw, approve, reject, reopen, publish, start, complete, cancel) — the permission of the transition is checked',
  })
  @ApiZodBody('PlanTransitionRequest')
  @ApiEnvelope('WorkPlanDetail')
  transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.transition(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanTransitionRequest, body));
  }

  @Post(':id/items/move')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planReassign)
  @ApiOperation({
    summary:
      'Reassign / reschedule still-planned visits (listed items, or the whole remaining plan) with history; approval when an organization rule asks',
  })
  @ApiZodBody('PlanItemsMoveRequest')
  @ApiEnvelope('PlanItemsMoveResult')
  moveItems(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.exceptions.moveItems(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanItemsMoveRequest, body));
  }

  @Get(':id/versions')
  @RequirePermissions(PERM.planView)
  @ApiOperation({ summary: 'Append-only versions of a plan (newest first)' })
  @ApiEnvelope('PlanVersionsResult')
  versions(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.versions(auth, uuidParam(id));
  }

  @Get(':id/versions/:version')
  @RequirePermissions(PERM.planView)
  @ApiOperation({ summary: 'One plan version with its snapshot (plan fields + items)' })
  @ApiEnvelope('PlanVersionSnapshot')
  version(@Auth() auth: AuthContext, @Param('id') id: string, @Param('version', ParseIntPipe) version: number) {
    return this.s.version(auth, uuidParam(id), version);
  }

  @Post(':id/change-requests')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planChangeRequest)
  @ApiOperation({ summary: 'Request a change of a locked plan (diff + reason) → approval → new plan version' })
  @ApiZodBody('PlanChangeRequestCreate')
  @ApiEnvelope('PlanChangeRequestRow')
  requestChange(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.changes.create(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanChangeRequestCreate, body));
  }
}

/** PHASE8_CONTRACT §2 / §11.1 — plan change requests (manual decision when no approval rule routes them). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/plan-change-requests')
@SkipDevice()
@RequiresModule(PLANNING_MODULE)
export class PlanChangeRequestsController {
  constructor(private readonly s: PlanChangesService) {}

  @Get()
  @RequireAnyPermission(PERM.planView, PERM.planChangeApprove, PERM.planChangeRequest)
  @ApiOperation({ summary: 'Change requests of plans in the caller’s scope (and their own)' })
  @ApiZodQuery(PlanChangeRequestsQuery)
  @ApiEnvelope('PlanChangeRequestList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(PlanChangeRequestsQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post(':id/decision')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planChangeApprove)
  @ApiOperation({ summary: 'Approve (applies the diff as a new plan version) or reject a change request' })
  @ApiZodBody('PlanChangeDecisionRequest')
  @ApiEnvelope('PlanChangeRequestRow')
  decide(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.decide(auth, uuidParam(id), parseOrThrow(PlanChangeDecisionRequest, body));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequireAnyPermission(PERM.planChangeRequest, PERM.planView)
  @ApiOperation({ summary: 'The requester cancels a pending change request' })
  @ApiZodBody('PlanChangeCancelRequest')
  @ApiEnvelope('PlanChangeRequestRow')
  cancel(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.cancel(auth, uuidParam(id), parseOrThrow(PlanChangeCancelRequest, body));
  }
}

/** PHASE8_CONTRACT §3 / §11.1 — the field user's plans (read) and change proposals (online). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/plans')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(PLANNING_MODULE)
export class MobilePlansController {
  constructor(
    private readonly s: PlansService,
    private readonly changes: PlanChangesService,
    private readonly gates: GatesService,
    private readonly own: OwnDayPlansService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'My weekly and daily plan covering `date` (default today), items with source + history' })
  @ApiQuery({ name: 'date', required: false })
  @ApiEnvelope('MobilePlans')
  async mine(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.plans));
    const authz = authzOf(req);
    const mine = await this.s.mine(auth, parseOrThrow(MobilePlansQuery, query).date, authz);
    // simulator part 2: where "Plan my day" may start (plan.own.create holders)
    return { ...mine, ownDay: authz.permissions.has(PERM.planOwnCreate) ? await this.own.startDay(auth) : null };
  }

  @Post(':id/transitions')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({
    summary:
      'Workflow action on my own weekly plan from a draft-side state (submit, withdraw) — the permission of the transition is checked (plan.record.submit by default). Phase 10 (§11.9.1): also my own daily plan that I made, with plan.own.create (submit after today’s lock time → 409 PLAN_LOCKED)',
  })
  @ApiZodBody('PlanTransitionRequest')
  @ApiEnvelope('WorkPlanDetail')
  async transitionMine(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, [...(await this.gates.anyOf(GATE.plans)), ...(await this.gates.anyOf(GATE.planOwn))]);
    return this.s.transitionMine(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanTransitionRequest, body));
  }

  @Post('day')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({
    summary:
      'Create my own daily plan (plan.own.create; online, Idempotency-Key), submitted in the same transaction unless submit=false. 409 WEEK_PLAN_COVERS / DUPLICATE PLAN_EXISTS / PLAN_LOCKED (LOCK_TIME); 400 date NON_WORKING_DAY, item issues',
  })
  @ApiZodBody('MobileDayPlanCreateRequest')
  @ApiEnvelope('WorkPlanDetail')
  async createDay(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.planOwn));
    return this.own.create(auth, authzOf(req), parseOrThrow(MobileDayPlanCreateRequest, body));
  }

  @Post(':id/edit')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({
    summary:
      'One all-or-nothing edit of my own daily plan that I made (plan.own.create), while editable: 404 not mine, 409 PLAN_LOCKED / VERSION_CONFLICT',
  })
  @ApiZodBody('PlanEditRequest')
  @ApiEnvelope('WorkPlanDetail')
  async editDay(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.planOwn));
    return this.s.editMine(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanEditRequest, body));
  }

  @Post(':id/change-requests')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({
    summary: 'Propose a change to my approved plan (policy planning.fieldCanProposeChanges; online, approval inbox)',
  })
  @ApiZodBody('PlanChangeRequestCreate')
  @ApiEnvelope('PlanChangeRequestRow')
  async requestChange(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.planChange));
    return this.changes.create(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanChangeRequestCreate, body), {
      mobile: true,
    });
  }
}
