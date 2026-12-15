import { Body, Controller, Get, Param, Patch, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { SkipDevice } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { EntityKey } from '../contracts/entities.js';
import {
  TransitionRequest,
  WorkflowCreateRequest,
  WorkflowKey,
  WorkflowPublishRequest,
  WorkflowUpdateRequest,
} from '../contracts/workflows.js';
import { ENTITY_MODULE } from '../entities/entity-permissions.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { authzOf } from '../rbac/assert-permission.js';
import { AuthenticatedOnly, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { WorkflowRuntimeService } from './workflow-runtime.service.js';
import { WorkflowStudioService } from './workflow-studio.service.js';

const wfKey = (k: string) => {
  const r = WorkflowKey.safeParse(k);
  if (!r.success) throw new AppError('NOT_FOUND', 'Workflow not found');
  return r.data;
};
const entityKey = (k: string) => {
  const r = EntityKey.safeParse(k);
  if (!r.success) throw new AppError('NOT_FOUND', 'Entity not found');
  return r.data;
};

/** PHASE6_CONTRACT §4 / §11.5 — workflow studio (web, studio.workflow.manage). */
@ApiTags('studio')
@ApiBearerAuth()
@Controller('admin/studio/workflows')
@SkipDevice()
@RequiresModule(ENTITY_MODULE)
export class WorkflowStudioController {
  constructor(private readonly studio: WorkflowStudioService) {}

  @Get()
  @RequirePermissions(PERM.studioWorkflow)
  @ApiOperation({ summary: 'Workflows (seeded defaults + custom) with published version and draft state' })
  @ApiEnvelope('WorkflowSummaryList')
  list(@Auth() auth: AuthContext) {
    return this.studio.list(auth);
  }

  @Post()
  @RequirePermissions(PERM.studioWorkflow)
  @ApiOperation({ summary: 'Create a workflow draft (checked: states, transitions, permissions, forms, rules)' })
  @ApiZodBody('WorkflowCreateRequest')
  @ApiEnvelope('WorkflowDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.studio.create(auth, parseOrThrow(WorkflowCreateRequest, body));
  }

  @Get(':key')
  @RequirePermissions(PERM.studioWorkflow)
  @ApiOperation({ summary: 'Workflow with draft, published definition and versions' })
  @ApiEnvelope('WorkflowDetail')
  get(@Auth() auth: AuthContext, @Param('key') k: string) {
    return this.studio.get(auth, wfKey(k));
  }

  @Patch(':key')
  @RequirePermissions(PERM.studioWorkflow)
  @ApiOperation({ summary: 'Save the draft (version = draft version, 0 when none yet)' })
  @ApiZodBody('WorkflowUpdateRequest')
  @ApiEnvelope('WorkflowDetail')
  update(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.studio.update(auth, wfKey(k), parseOrThrow(WorkflowUpdateRequest, body));
  }

  @Post(':key/publish')
  @RequirePermissions(PERM.studioWorkflow)
  @ApiOperation({
    summary: 'Publish the draft (dryRun = diff + records per version / state); records keep their version',
  })
  @ApiZodBody('WorkflowPublishRequest')
  @ApiEnvelope('WorkflowPublishResult')
  publish(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.studio.publish(auth, wfKey(k), parseOrThrow(WorkflowPublishRequest, body));
  }
}

/** PHASE6_CONTRACT §4 / §11.5 — record transitions (web + mobile; permission checked per transition). */
@ApiTags('entities')
@ApiBearerAuth()
@Controller('entities')
@RequiresModule(ENTITY_MODULE)
export class RecordWorkflowController {
  constructor(private readonly runtime: WorkflowRuntimeService) {}

  @Get(':key/records/:id/workflow')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'State, transitions the caller may run now (needsApproval flag) and history' })
  @ApiEnvelope('RecordWorkflowView')
  view(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Param('id') id: string) {
    return this.runtime.view(auth, authzOf(req), entityKey(k), uuidParam(id));
  }

  @Post(':key/records/:id/transitions')
  @AuthenticatedOnly()
  @ApiOperation({
    summary:
      'Run a transition (idempotent on operationId): permission + scope + guard + evidence; an approval rule makes ' +
      'the record wait (outcome PENDING_APPROVAL)',
  })
  @ApiZodBody('TransitionRequest')
  @ApiEnvelope('TransitionResult')
  transition(
    @Auth() auth: AuthContext,
    @Req() req: Request,
    @Param('key') k: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.runtime.transition(
      auth,
      authzOf(req),
      entityKey(k),
      uuidParam(id),
      parseOrThrow(TransitionRequest, body),
    );
  }
}
