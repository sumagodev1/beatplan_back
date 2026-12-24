import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  DailyGenerateRequest,
  DailyPublishRequest,
  PlanCandidatesQuery,
  PlanCopyRequest,
  PlanGenerateRequest,
  PlanRecurrenceCreateRequest,
  PlanRecurrencesQuery,
  PlanRecurrenceUpdateRequest,
  PlanTemplateApplyRequest,
  PlanTemplateCreateRequest,
  PlanTemplatesQuery,
  PlanTemplateUpdateRequest,
} from '../contracts/planning.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { PlanBuilderService } from './plan-builder.service.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { PLANNING_MODULE } from './plan-store.js';

const VersionQuery = z.object({ version: z.coerce.number().int().min(1) });

/** PHASE8_CONTRACT §2 / §11.2 — generation, daily publish, plan builder support (module beat_planning). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequiresModule(PLANNING_MODULE)
export class PlanBuilderController {
  constructor(
    private readonly gen: PlanGenerationService,
    private readonly b: PlanBuilderService,
  ) {}

  @Post('plans/:id/generate')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({
    summary:
      'Add the missing generated items to a weekly plan (beats on their days, due customers, recurrences, carry-forward; calendar + capacity)',
  })
  @ApiZodBody('PlanGenerateRequest')
  @ApiEnvelope('PlanGenerateResult')
  generate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.gen.generate(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanGenerateRequest, body));
  }

  @Get('plans/:id/impact')
  @RequirePermissions(PERM.planView)
  @ApiOperation({
    summary: 'Impact preview: capacity, duplicates, holiday / weekly-off / absence conflicts, inactive customers',
  })
  @ApiEnvelope('PlanImpact')
  impact(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    return this.gen.impact(auth, authzOf(req), uuidParam(id));
  }

  @Get('plans/:id/candidates')
  @RequireAnyPermission(PERM.planEdit, PERM.planCreate, PERM.planView)
  @ApiOperation({ summary: 'Customer candidates for the plan owner (filters, bbox, lasso polygon, due for visit)' })
  @ApiZodQuery(PlanCandidatesQuery)
  @ApiEnvelope('PlanCandidateList', { paginated: true })
  async candidates(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PlanCandidatesQuery, query);
    const r = await this.b.candidates(auth, uuidParam(id), q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('plans/:id/copy')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({ summary: 'Copy the visits of another plan of the same kind (other week / employee), same weekday' })
  @ApiZodBody('PlanCopyRequest')
  @ApiEnvelope('PlanBulkResult')
  copy(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.b.copy(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanCopyRequest, body));
  }

  @Post('plans/:id/apply-template')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planEdit)
  @ApiOperation({ summary: 'Apply a plan template (visits by weekday) to the plan' })
  @ApiZodBody('PlanTemplateApplyRequest')
  @ApiEnvelope('PlanBulkResult')
  applyTemplate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.b.applyTemplate(auth, authzOf(req), uuidParam(id), parseOrThrow(PlanTemplateApplyRequest, body));
  }

  @Post('planning/daily/generate')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planCreate)
  @ApiOperation({ summary: 'Create the daily plans of a day from approved weekly plans (employees in my scope)' })
  @ApiZodBody('DailyGenerateRequest')
  @ApiEnvelope('DailyGenerateResult')
  generateDaily(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.gen.generateDaily(auth, parseOrThrow(DailyGenerateRequest, body));
  }

  @Post('planning/daily/publish')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planPublish)
  @ApiOperation({ summary: 'Publish the daily plans of a day in my scope (or the given ones) → planned visits' })
  @ApiZodBody('DailyPublishRequest')
  @ApiEnvelope('DailyPublishResult')
  publishDaily(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.gen.publishDaily(auth, parseOrThrow(DailyPublishRequest, body));
  }

  // ───────────── templates ─────────────

  @Get('plan-templates')
  @RequireAnyPermission(PERM.planTemplateManage, PERM.planEdit, PERM.planCreate)
  @ApiOperation({ summary: 'Plan templates I can use (mine, or made for people in my scope)' })
  @ApiZodQuery(PlanTemplatesQuery)
  @ApiEnvelope('PlanTemplateList', { paginated: true })
  async templates(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(PlanTemplatesQuery, query);
    const r = await this.b.listTemplates(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('plan-templates')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planTemplateManage)
  @ApiOperation({ summary: 'Save a plan template (items by weekday, or from a weekly plan)' })
  @ApiZodBody('PlanTemplateCreateRequest')
  @ApiEnvelope('PlanTemplate')
  createTemplate(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.b.createTemplate(auth, parseOrThrow(PlanTemplateCreateRequest, body));
  }

  @Patch('plan-templates/:id')
  @RequirePermissions(PERM.planTemplateManage)
  @ApiOperation({ summary: 'Update a plan template' })
  @ApiZodBody('PlanTemplateUpdateRequest')
  @ApiEnvelope('PlanTemplate')
  updateTemplate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.b.updateTemplate(auth, uuidParam(id), parseOrThrow(PlanTemplateUpdateRequest, body));
  }

  @Delete('plan-templates/:id')
  @RequirePermissions(PERM.planTemplateManage)
  @ApiOperation({ summary: 'Delete a plan template (soft)' })
  @ApiQuery({ name: 'version', required: true })
  deleteTemplate(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    return this.b.deleteTemplate(auth, uuidParam(id), parseOrThrow(VersionQuery, query).version);
  }

  // ───────────── recurrences ─────────────

  @Get('plan-recurrences')
  @RequireAnyPermission(PERM.planTemplateManage, PERM.planEdit, PERM.planView)
  @ApiOperation({ summary: 'Recurring visits of people in my scope' })
  @ApiZodQuery(PlanRecurrencesQuery)
  @ApiEnvelope('PlanRecurrenceList', { paginated: true })
  async recurrences(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(PlanRecurrencesQuery, query);
    const r = await this.b.listRecurrences(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('plan-recurrences')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.planTemplateManage)
  @ApiOperation({ summary: 'Create a recurring visit (weekly, every N weeks, a day of the month) used by generation' })
  @ApiZodBody('PlanRecurrenceCreateRequest')
  @ApiEnvelope('PlanRecurrence')
  createRecurrence(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.b.createRecurrence(auth, parseOrThrow(PlanRecurrenceCreateRequest, body));
  }

  @Patch('plan-recurrences/:id')
  @RequirePermissions(PERM.planTemplateManage)
  @ApiOperation({ summary: 'Update / pause a recurring visit' })
  @ApiZodBody('PlanRecurrenceUpdateRequest')
  @ApiEnvelope('PlanRecurrence')
  updateRecurrence(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.b.updateRecurrence(auth, uuidParam(id), parseOrThrow(PlanRecurrenceUpdateRequest, body));
  }

  @Delete('plan-recurrences/:id')
  @RequirePermissions(PERM.planTemplateManage)
  @ApiOperation({ summary: 'Delete a recurring visit (soft)' })
  @ApiQuery({ name: 'version', required: true })
  deleteRecurrence(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    return this.b.deleteRecurrence(auth, uuidParam(id), parseOrThrow(VersionQuery, query).version);
  }
}
