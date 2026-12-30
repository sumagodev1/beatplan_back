import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { ForOwnPerson } from '../common/guards/own-person.guard.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  MobileTasksQuery,
  TaskCommentRequest,
  TaskCreateRequest,
  TaskReassignRequest,
  TasksQuery,
  TaskTransitionRequest,
  TaskUpdateRequest,
} from '../contracts/tasks.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { TASK_MODULE, TasksService } from './tasks.service.js';

const ANY = [PERM.taskView, PERM.taskCreate, PERM.taskClose, PERM.taskExecute] as const;

/** A comment with a `clientId` is recognised by the handler itself, without a key and after any time. */
const hasClientId = (body: unknown) => typeof (body as { clientId?: unknown } | null)?.clientId === 'string';

/** PHASE9_CONTRACT §7 — tasks on the web (the phone uses sync entity `task` + pull dataset `tasks`). */
@ApiTags('tasks')
@ApiBearerAuth()
@Controller('admin/tasks')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule(TASK_MODULE)
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  @Get('states')
  @RequireAnyPermission(...ANY)
  @ApiOperation({ summary: 'States of the published task workflow (filters / chips)' })
  @ApiEnvelope('WorkflowStateList')
  states(@Auth() auth: AuthContext) {
    return this.tasks.states(auth);
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.taskCreate)
  @ApiOperation({ summary: 'Assign a task to people / a team in my scope (one task per person, shared batchId)' })
  @ApiZodBody('TaskCreateRequest')
  @ApiEnvelope('TaskCreateResult')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.tasks.create(auth, parseOrThrow(TaskCreateRequest, body));
  }

  @Get()
  @RequireAnyPermission(...ANY)
  @ApiOperation({ summary: 'Tasks I see: assigned to me, created by me, or of people in my scope' })
  @ApiZodQuery(TasksQuery)
  @ApiEnvelope('TaskRow', { paginated: true, array: true })
  list(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.tasks.list(auth, parseOrThrow(TasksQuery, q));
  }

  @Get(':id')
  @RequireAnyPermission(...ANY)
  @ApiOperation({ summary: 'Task detail: allowed actions, history, attachments, evidence rule' })
  @ApiEnvelope('TaskDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    return this.tasks.detail(auth, authzOf(req), uuidParam(id));
  }

  @Post(':id/transitions')
  @HttpCode(200)
  @Idempotent()
  @RequireAnyPermission(PERM.taskExecute, PERM.taskClose, PERM.taskCreate)
  @ApiOperation({
    summary:
      'Run a workflow action (409 INVALID_TRANSITION / APPROVAL_PENDING; 403 NOT_ASSIGNEE / SELF_APPROVAL_FORBIDDEN; 400 EVIDENCE_REQUIRED, comment REQUIRED)',
  })
  @ApiZodBody('TaskTransitionRequest')
  @ApiEnvelope('TaskDetail')
  transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.tasks.transition(auth, authzOf(req), uuidParam(id), parseOrThrow(TaskTransitionRequest, body));
  }

  @Patch(':id')
  @RequirePermissions(PERM.taskCreate)
  @ApiOperation({ summary: 'Edit an open task (title, description, due, priority)' })
  @ApiZodBody('TaskUpdateRequest')
  @ApiEnvelope('TaskRow')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tasks.update(auth, uuidParam(id), parseOrThrow(TaskUpdateRequest, body));
  }

  @Post(':id/reassign')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.taskCreate)
  @ApiOperation({ summary: 'Reassign to another person in my scope (history kept; restarts in the initial state)' })
  @ApiZodBody('TaskReassignRequest')
  @ApiEnvelope('TaskRow')
  reassign(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tasks.reassign(auth, uuidParam(id), parseOrThrow(TaskReassignRequest, body));
  }

  @Post(':id/comments')
  @HttpCode(200)
  @ForOwnPerson()
  @Idempotent({ repeatable: hasClientId, volatile: ['forUserId'] })
  @RequireAnyPermission(...ANY)
  @ApiOperation({ summary: 'Comment on a task' })
  @ApiZodBody('TaskCommentRequest')
  @ApiEnvelope('TaskRow')
  comment(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tasks.comment(auth, uuidParam(id), parseOrThrow(TaskCommentRequest, body));
  }
}

/**
 * Phase 10 (PHASE10_CONTRACT §7.2) — the manager's team tasks on the phone (online): same service, shapes, scope and
 * audit as /admin/tasks. The assignee's own actions (accept / start / submit) stay on sync entity `task`.
 */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/tasks')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(TASK_MODULE)
export class MobileTasksController {
  constructor(private readonly tasks: TasksService) {}

  @Get()
  @ApiOperation({ summary: 'Tasks I see (scope=mine | team), filters as the web list' })
  @ApiZodQuery(MobileTasksQuery)
  @ApiEnvelope('TaskRow', { paginated: true, array: true })
  list(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    assertAnyHeld(req, ANY);
    const { scope, ...q } = parseOrThrow(MobileTasksQuery, query);
    return this.tasks.list(
      auth,
      { ...q, ...(scope === 'mine' ? { mine: true } : {}) },
      { othersOnly: scope === 'team' },
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'Task detail: allowed actions, history, comments, attachments, evidence rule' })
  @ApiEnvelope('TaskDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    assertAnyHeld(req, ANY);
    return this.tasks.detail(auth, authzOf(req), uuidParam(id));
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.taskCreate)
  @ApiOperation({ summary: 'Assign a task to people / a team in my scope (task.record.create)' })
  @ApiZodBody('TaskCreateRequest')
  @ApiEnvelope('TaskCreateResult')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.tasks.create(auth, parseOrThrow(TaskCreateRequest, body));
  }

  @Post(':id/reassign')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.taskCreate)
  @ApiOperation({ summary: 'Reassign to another person in my scope (task.record.create)' })
  @ApiZodBody('TaskReassignRequest')
  @ApiEnvelope('TaskRow')
  reassign(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tasks.reassign(auth, uuidParam(id), parseOrThrow(TaskReassignRequest, body));
  }

  @Post(':id/transitions')
  @HttpCode(200)
  @Idempotent()
  @RequireAnyPermission(PERM.taskClose, PERM.taskCreate)
  @ApiOperation({
    summary:
      'Supervisor action: close / return / cancel (409 INVALID_TRANSITION; 403 SELF_APPROVAL_FORBIDDEN; comment REQUIRED where the workflow says so)',
  })
  @ApiZodBody('TaskTransitionRequest')
  @ApiEnvelope('TaskDetail')
  transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.tasks.transition(auth, authzOf(req), uuidParam(id), parseOrThrow(TaskTransitionRequest, body));
  }

  @Post(':id/comments')
  @HttpCode(200)
  @ForOwnPerson()
  @Idempotent({ repeatable: hasClientId, volatile: ['forUserId'] })
  @ApiOperation({
    summary:
      'Comment on a task I see. A repetition (same clientId) changes nothing and answers 200; SavedComment when the ' +
      'task is no longer mine to see. The same clientId with other content: 409 CLIENT_ID_USED',
  })
  @ApiZodBody('TaskCommentRequest')
  @ApiEnvelope('TaskRow', { or: 'SavedComment' })
  comment(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, ANY);
    return this.tasks.comment(auth, uuidParam(id), parseOrThrow(TaskCommentRequest, body), 'MOBILE');
  }
}
