import { Body, Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { paginated } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  FormCreateRequest,
  FormKey,
  FormPublishRequest,
  FormStatusRequest,
  FormSubmissionListQuery,
  FormSubmitRequest,
  FormUpdateRequest,
  MyFormSubmissionQuery,
  PublishedFormListQuery,
  PublishedFormQuery,
} from '../contracts/forms.js';
import { ENTITY_MODULE } from '../entities/entity-permissions.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { FormsService } from './forms.service.js';
import { WORK_FORM_PURPOSES } from './work-forms.js';

const key = (k: string) => {
  const r = FormKey.safeParse(k);
  if (!r.success) throw new AppError('NOT_FOUND', 'Form not found');
  return r.data;
};

/** PHASE6_CONTRACT §3 / §11.4 — Form studio (web, studio.form.manage). */
@ApiTags('studio')
@ApiBearerAuth()
@Controller('admin/studio/forms')
@SkipDevice()
@RequiresModule(ENTITY_MODULE)
export class FormStudioController {
  constructor(private readonly forms: FormsService) {}

  @Get()
  @RequirePermissions(PERM.studioForm)
  @ApiOperation({ summary: 'Forms of the organization (all statuses) with submission counts' })
  @ApiEnvelope('FormSummaryList')
  list(@Auth() auth: AuthContext) {
    return this.forms.list(auth);
  }

  @Post()
  @RequirePermissions(PERM.studioForm)
  @ApiOperation({ summary: 'Create a DRAFT form (limit max_forms; schema optional, checked by the engine)' })
  @ApiZodBody('FormCreateRequest')
  @ApiEnvelope('FormDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.forms.create(auth, parseOrThrow(FormCreateRequest, body));
  }

  @Get(':key')
  @RequirePermissions(PERM.studioForm)
  @ApiOperation({ summary: 'Form with draft, published schema and versions' })
  @ApiEnvelope('FormDetail')
  get(@Auth() auth: AuthContext, @Param('key') k: string) {
    return this.forms.get(auth, key(k));
  }

  @Patch(':key')
  @RequirePermissions(PERM.studioForm)
  @ApiOperation({ summary: 'Save labels / description / draft schema (400 details[] with paths)' })
  @ApiZodBody('FormUpdateRequest')
  @ApiEnvelope('FormDetail')
  update(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.forms.update(auth, key(k), parseOrThrow(FormUpdateRequest, body));
  }

  @Post(':key/publish')
  @RequirePermissions(PERM.studioForm)
  @ApiOperation({ summary: 'Publish the draft as a new version (dryRun = diff + impact only)' })
  @ApiZodBody('FormPublishRequest')
  @ApiEnvelope('FormPublishResult')
  publish(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.forms.publish(auth, key(k), parseOrThrow(FormPublishRequest, body));
  }

  @Post(':key/deactivate')
  @RequirePermissions(PERM.studioForm)
  @ApiOperation({ summary: 'Deactivate (no new submissions; submissions kept)' })
  @ApiZodBody('FormStatusRequest')
  @ApiEnvelope('FormDetail')
  deactivate(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.forms.setStatus(auth, key(k), false, parseOrThrow(FormStatusRequest, body));
  }

  @Post(':key/activate')
  @RequirePermissions(PERM.studioForm)
  @ApiOperation({ summary: 'Re-activate a published form' })
  @ApiZodBody('FormStatusRequest')
  @ApiEnvelope('FormDetail')
  activate(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.forms.setStatus(auth, key(k), true, parseOrThrow(FormStatusRequest, body));
  }
}

/** PHASE6_CONTRACT §3 / §11.4 — published forms and submissions (web + mobile). */
@ApiTags('forms')
@ApiBearerAuth()
@Controller('forms')
@RequiresModule(ENTITY_MODULE)
export class FormsController {
  constructor(private readonly forms: FormsService) {}

  @Get()
  // GAPS (web): a submissions viewer needs the labels too — either permission (published versions only)
  @RequireAnyPermission(PERM.formSubmissionCreate, PERM.formSubmissionView)
  @ApiOperation({
    summary:
      'Active published forms (current versions), optionally of one purpose (form.submission.create or form.submission.view)',
  })
  @ApiQuery({ name: 'purpose', required: false })
  @ApiEnvelope('PublishedFormList')
  list(@Auth() auth: AuthContext, @Req() req: Request, @Query() q: unknown) {
    return this.forms.publishedList(auth, authzOf(req), parseOrThrow(PublishedFormListQuery, q).purpose);
  }

  @Get('submissions/:id')
  @RequirePermissions(PERM.formSubmissionView)
  @ApiOperation({ summary: 'One submission in scope (form.submission.view; scope = submitter)' })
  @ApiEnvelope('FormSubmission')
  submission(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string) {
    return this.forms.getSubmission(auth, authzOf(req), uuidParam(id));
  }

  @Get(':key/published')
  @RequireAnyPermission(PERM.formSubmissionCreate, PERM.formSubmissionView)
  @ApiOperation({
    summary:
      'Published schema of a form (current, or ?version= an older published one). form.submission.view alone: the ' +
      'current version, or an older one only when a submission I may read was made with it',
  })
  @ApiQuery({ name: 'version', required: false })
  @ApiEnvelope('PublishedForm')
  published(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Query() q: unknown) {
    return this.forms.published(auth, authzOf(req), key(k), parseOrThrow(PublishedFormQuery, q).version);
  }

  @Post(':key/submissions')
  @RequirePermissions(PERM.formSubmissionCreate)
  @ApiOperation({
    summary:
      'Submit (form.submission.create): validated by the engine + AJV against formVersion (default current); ' +
      'idempotent on operationId',
  })
  @ApiZodBody('FormSubmitRequest')
  @ApiEnvelope('FormSubmission')
  submit(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Body() body: unknown) {
    return this.forms.submit(auth, authzOf(req), key(k), parseOrThrow(FormSubmitRequest, body));
  }

  @Get(':key/submissions')
  @RequirePermissions(PERM.formSubmissionView)
  @ApiOperation({ summary: 'Submissions in scope, newest first (keyset cursor)' })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiEnvelope('FormSubmissionList', { paginated: true })
  async submissions(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Query() q: unknown) {
    const r = await this.forms.listSubmissions(auth, authzOf(req), key(k), parseOrThrow(FormSubmissionListQuery, q));
    return paginated(r.data, r.nextCursor, r.hasMore);
  }
}

/** Phase 10 (PHASE10_CONTRACT §11.9.3) — my own form submissions on the phone (online, paged). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/forms')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(ENTITY_MODULE)
export class MobileFormsController {
  constructor(
    private readonly forms: FormsService,
    private readonly gates: GatesService,
  ) {}

  @Get('submissions')
  @ApiOperation({
    summary:
      'My own form submissions (all forms or ?formKey=), newest first, keyset cursor; submissions about a record I can no longer see are left out',
  })
  @ApiZodQuery(MyFormSubmissionQuery)
  @ApiEnvelope('MyFormSubmissionPage')
  async mine(@Auth() auth: AuthContext, @Req() req: Request, @Query() q: unknown) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.forms));
    return this.forms.mySubmissions(auth, authzOf(req), parseOrThrow(MyFormSubmissionQuery, q));
  }
}

/**
 * Simulator run 2 H2 (PHASE10_CONTRACT §11.10): a work form (visit purpose form, task / claim form) loads with the
 * permission of that work — least privilege: field staff need no form.submission.create (and the organization no
 * dynamic-entities module) to answer the form of their own visit. Module + gate per purpose (WORK_FORM_PURPOSES).
 */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/work-forms')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
export class MobileWorkFormsController {
  constructor(
    private readonly forms: FormsService,
    private readonly gates: GatesService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Get(':key')
  @ApiOperation({
    summary:
      'Published schema of a work form (purpose visit / task / claim; current or ?version=) for the person doing that work: ' +
      "the purpose's module on + its sync gate (visit edit / task execute / claim submit); other purposes 404",
  })
  @ApiQuery({ name: 'version', required: false })
  @ApiEnvelope('PublishedForm')
  async published(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Query() q: unknown) {
    const held = authzOf(req).permissions;
    const modules = await this.entitlements.enabledModules(auth.tenantId);
    const allowed = async (purpose: string) => {
      const w = WORK_FORM_PURPOSES[purpose];
      if (!w || !modules.includes(w.module)) return false;
      return (await this.gates.anyOf(w.gate)).some((p) => held.has(p));
    };
    return this.forms.publishedForWork(
      auth,
      key(k),
      allowed,
      parseOrThrow(PublishedFormQuery, q).version,
      authzOf(req),
    );
  }
}
