import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  IssueCommentRequest,
  IssueCreateRequest,
  IssueEscalateRequest,
  IssuesQuery,
  MobileIssuesQuery,
  ReplanningDetailQuery,
  IssueTransitionRequest,
  ReplanningCreateRequest,
  ReplanningEventsQuery,
  ReplanningTransitionRequest,
} from '../contracts/planning.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { IssuesService } from './issues.service.js';
import { PLANNING_MODULE } from './plan-store.js';
import { ReplanningService } from './replanning.service.js';

/** A reply with an `operationId` is recognised by the handler itself, without a key and after any time. */
const hasOperationId = (body: unknown) => {
  const id = (body as { operationId?: unknown } | null)?.operationId;
  return typeof id === 'string' && id !== '';
};

const perms = (req: Request) => authzOf(req).permissions;

/** PHASE8_CONTRACT §5.4 / §11.5 — absence replanning (manager, web). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/replanning-events')
@SkipDevice()
@RequiresModule(PLANNING_MODULE)
export class ReplanningController {
  constructor(private readonly s: ReplanningService) {}

  @Get()
  @RequireAnyPermission(PERM.replanManage, PERM.exceptionView)
  @ApiOperation({ summary: 'Absence replanning events in my scope' })
  @ApiZodQuery(ReplanningEventsQuery)
  @ApiEnvelope('ReplanningEventList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(ReplanningEventsQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.replanManage)
  @ApiOperation({
    summary: 'Mark an employee absent for a date range → ABSENCE exceptions, team availability, suggestions',
  })
  @ApiZodBody('ReplanningCreateRequest')
  @ApiEnvelope('ReplanningEventDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.create(auth, parseOrThrow(ReplanningCreateRequest, body));
  }

  @Get(':id')
  @RequireAnyPermission(PERM.replanManage, PERM.exceptionView)
  @ApiOperation({ summary: 'Event with affected work, team availability and suggestions' })
  @ApiEnvelope('ReplanningEventDetail')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number, description: 'affected work per page (1–500, 100)' })
  detail(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    return this.s.detail(auth, uuidParam(id), parseOrThrow(ReplanningDetailQuery, query));
  }

  @Post(':id/transitions')
  @HttpCode(200)
  @RequirePermissions(PERM.replanManage)
  @ApiOperation({ summary: 'close (done) or cancel (employee available: open absence exceptions close)' })
  @ApiZodBody('ReplanningTransitionRequest')
  @ApiEnvelope('ReplanningEventDetail')
  transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.transition(auth, uuidParam(id), parseOrThrow(ReplanningTransitionRequest, body));
  }
}

/**
 * Phase 10 (PHASE10_CONTRACT §7.2) — the manager's replanning on the phone: same service, shapes, scope and audit as
 * /admin/replanning-events (online only; Idempotency-Key on create).
 */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/replanning-events')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(PLANNING_MODULE)
export class MobileReplanningController {
  constructor(private readonly s: ReplanningService) {}

  @Get()
  @ApiOperation({ summary: 'Absence replanning events in my scope (replan.record.manage | exception.record.view)' })
  @ApiZodQuery(ReplanningEventsQuery)
  @ApiEnvelope('ReplanningEventList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, [PERM.replanManage, PERM.exceptionView]);
    const q = parseOrThrow(ReplanningEventsQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.replanManage)
  @ApiOperation({ summary: 'Mark a team member absent for a date range (replan.record.manage)' })
  @ApiZodBody('ReplanningCreateRequest')
  @ApiEnvelope('ReplanningEventDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.create(auth, parseOrThrow(ReplanningCreateRequest, body));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Event with affected work, team availability and suggestions' })
  @ApiEnvelope('ReplanningEventDetail')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number, description: 'affected work per page (1–500, 100)' })
  detail(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, [PERM.replanManage, PERM.exceptionView]);
    return this.s.detail(auth, uuidParam(id), parseOrThrow(ReplanningDetailQuery, query));
  }

  @Post(':id/transitions')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.replanManage)
  @ApiOperation({ summary: 'close (done) or cancel (employee available: open absence exceptions close)' })
  @ApiZodBody('ReplanningTransitionRequest')
  @ApiEnvelope('ReplanningEventDetail')
  transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.transition(auth, uuidParam(id), parseOrThrow(ReplanningTransitionRequest, body));
  }
}

/** PHASE8_CONTRACT §5.5 / §11.5 — coordination issues (web). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/issues')
@SkipDevice()
@RequiresModule(PLANNING_MODULE)
export class IssuesController {
  constructor(private readonly s: IssuesService) {}

  @Get()
  @RequireAnyPermission(PERM.issueView, PERM.issueCreate, PERM.issueRespond)
  @ApiOperation({ summary: 'Issues I raised, own, or that involve people in my scope' })
  @ApiZodQuery(IssuesQuery)
  @ApiEnvelope('IssueList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(IssuesQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @RequireAnyPermission(PERM.issueCreate, PERM.issueRespond)
  @ApiOperation({ summary: 'Raise an issue (default: to my reporting manager)' })
  @ApiZodBody('IssueCreateRequest')
  @ApiEnvelope('IssueDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    return this.s.create(auth, perms(req), parseOrThrow(IssueCreateRequest, body));
  }

  @Get(':id')
  @RequireAnyPermission(PERM.issueView, PERM.issueCreate, PERM.issueRespond)
  @ApiOperation({ summary: 'Issue with its thread and the workflow actions I may run' })
  @ApiEnvelope('IssueDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    return this.s.detail(auth, perms(req), uuidParam(id));
  }

  @Post(':id/comments')
  @HttpCode(200)
  @Idempotent({ repeatable: hasOperationId })
  @RequireAnyPermission(PERM.issueView, PERM.issueCreate, PERM.issueRespond)
  @ApiOperation({ summary: 'Reply on an issue I can see' })
  @ApiZodBody('IssueCommentRequest')
  @ApiEnvelope('IssueDetail')
  comment(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.comment(auth, perms(req), uuidParam(id), parseOrThrow(IssueCommentRequest, body));
  }

  @Post(':id/transitions')
  @HttpCode(200)
  @RequireAnyPermission(PERM.issueView, PERM.issueCreate, PERM.issueRespond)
  @ApiOperation({ summary: 'Run an issue workflow action (start / resolve / reopen / close by seed)' })
  @ApiZodBody('IssueTransitionRequest')
  @ApiEnvelope('IssueDetail')
  transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.transition(auth, perms(req), uuidParam(id), parseOrThrow(IssueTransitionRequest, body));
  }

  @Post(':id/escalate')
  @HttpCode(200)
  @RequirePermissions(PERM.issueRespond)
  @ApiOperation({ summary: 'Hand the issue to the next manager up' })
  @ApiZodBody('IssueEscalateRequest')
  @ApiEnvelope('IssueDetail')
  escalate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.escalate(auth, perms(req), uuidParam(id), parseOrThrow(IssueEscalateRequest, body));
  }
}

/** The phone (field user and managers): raise, read, reply, close — online only. Gate `mobile.issues`. */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/issues')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(PLANNING_MODULE)
export class MobileIssuesController {
  constructor(
    private readonly s: IssuesService,
    private readonly gates: GatesService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'My issues: box=all (raised by me or routed to me) | raised | assigned; newest change first',
  })
  @ApiZodQuery(MobileIssuesQuery)
  @ApiEnvelope('IssueList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.issues));
    const q = parseOrThrow(MobileIssuesQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({ summary: 'Raise an issue to my reporting manager (Idempotency-Key = the operationId)' })
  @ApiZodBody('IssueCreateRequest')
  @ApiEnvelope('IssueDetail')
  async create(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.issues));
    return this.s.create(auth, perms(req), parseOrThrow(IssueCreateRequest, body));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Issue with its thread' })
  @ApiEnvelope('IssueDetail')
  async detail(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.issues));
    return this.s.detail(auth, perms(req), uuidParam(id));
  }

  @Post(':id/comments')
  @HttpCode(200)
  @Idempotent({ repeatable: hasOperationId })
  @ApiOperation({
    summary:
      'Reply (Idempotency-Key = the operationId). A repetition (same operationId) changes nothing and answers 200; ' +
      'SavedComment when the issue is no longer mine to see. The same operationId with other content: 409 CLIENT_ID_USED',
  })
  @ApiZodBody('IssueCommentRequest')
  @ApiEnvelope('IssueDetail', { or: 'SavedComment' })
  async comment(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.issues));
    return this.s.comment(auth, perms(req), uuidParam(id), parseOrThrow(IssueCommentRequest, body), 'MOBILE');
  }

  @Post(':id/transitions')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run an issue workflow action (e.g. close / reopen a resolved issue)' })
  @ApiZodBody('IssueTransitionRequest')
  @ApiEnvelope('IssueDetail')
  async transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.issues));
    return this.s.transition(auth, perms(req), uuidParam(id), parseOrThrow(IssueTransitionRequest, body));
  }
}
