import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, SkipDevice } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { sendCsv } from '../common/export/csv.js';
import { paginated } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  CustomFieldsPutRequest,
  CustomFieldTarget,
  EntityCreateRequest,
  EntityKey,
  EntityPublishRequest,
  EntityStatusRequest,
  EntityUpdateRequest,
  RecordCreateRequest,
  RecordDeleteRequest,
  RecordImportRequest,
  RecordListQuery,
  RecordUpdateRequest,
  RelationCreateRequest,
} from '../contracts/entities.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { authzOf } from '../rbac/assert-permission.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ACTIVE_SUBSCRIPTION } from '../saas/module-keys.js';
import { CustomFieldsService } from './custom-fields.service.js';
import { EntityRecordsService } from './entity-records.service.js';
import { EntityStudioService } from './entity-studio.service.js';
import { ENTITY_MODULE } from './entity-permissions.js';

const key = (k: string) => {
  const r = EntityKey.safeParse(k);
  if (!r.success) throw new AppError('NOT_FOUND', 'Entity not found');
  return r.data;
};
const target = (t: string) => {
  const r = CustomFieldTarget.safeParse(t);
  if (!r.success) throw new AppError('NOT_FOUND', 'Unknown custom-field target');
  return r.data;
};

/** PHASE6_CONTRACT §2 / §11.3 — Entity Studio (web, studio.entity.manage, module dynamic_entities). */
/** The records list query (also accepted by the CSV export): RecordListQuery + at most 5 `f.<searchField>` filters. */
function listQuery(query: Record<string, unknown>) {
  const q = parseOrThrow(RecordListQuery, query);
  const filters: Record<string, string> = {};
  for (const [qk, v] of Object.entries(query)) {
    if (qk.startsWith('f.') && typeof v === 'string') filters[qk.slice(2)] = v.slice(0, 200);
  }
  if (Object.keys(filters).length > 5) {
    throw new AppError('VALIDATION_FAILED', 'At most 5 field filters', [
      { path: 'f', code: 'TOO_MANY', params: { max: 5 } },
    ]);
  }
  return { q, filters };
}

@ApiTags('studio')
@ApiBearerAuth()
@Controller('admin/studio/entities')
@SkipDevice()
@RequiresModule(ENTITY_MODULE)
export class EntityStudioController {
  constructor(private readonly studio: EntityStudioService) {}

  @Get()
  @RequirePermissions(PERM.studioEntity)
  @ApiOperation({ summary: 'Entities of the organization (all statuses) with record counts' })
  @ApiEnvelope('EntitySummaryList')
  list(@Auth() auth: AuthContext) {
    return this.studio.list(auth);
  }

  @Post()
  @RequirePermissions(PERM.studioEntity)
  @ApiOperation({ summary: 'Create a DRAFT entity (limit max_custom_entities; definition optional)' })
  @ApiZodBody('EntityCreateRequest')
  @ApiEnvelope('EntityDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.studio.create(auth, parseOrThrow(EntityCreateRequest, body));
  }

  @Get(':key')
  @RequirePermissions(PERM.studioEntity)
  @ApiOperation({ summary: 'Entity with draft, published definition, versions and generated permissions' })
  @ApiEnvelope('EntityDetail')
  get(@Auth() auth: AuthContext, @Param('key') k: string) {
    return this.studio.get(auth, key(k));
  }

  @Patch(':key')
  @RequirePermissions(PERM.studioEntity)
  @ApiOperation({ summary: 'Save labels / icon / draft definition (checked: 400 details[] with paths)' })
  @ApiZodBody('EntityUpdateRequest')
  @ApiEnvelope('EntityDetail')
  update(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.studio.update(auth, key(k), parseOrThrow(EntityUpdateRequest, body));
  }

  @Post(':key/publish')
  @RequirePermissions(PERM.studioEntity)
  @ApiOperation({
    summary: 'Publish the draft as a new version (dryRun = diff + impact; breaking changes need acceptBreaking)',
  })
  @ApiZodBody('EntityPublishRequest')
  @ApiEnvelope('EntityPublishResult')
  publish(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.studio.publish(auth, key(k), parseOrThrow(EntityPublishRequest, body));
  }

  @Post(':key/deactivate')
  @RequirePermissions(PERM.studioEntity)
  @ApiOperation({ summary: 'Deactivate (records kept, read-only hidden; permissions disabled)' })
  @ApiZodBody('EntityStatusRequest')
  @ApiEnvelope('EntityDetail')
  deactivate(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.studio.setStatus(auth, key(k), false, parseOrThrow(EntityStatusRequest, body));
  }

  @Post(':key/activate')
  @RequirePermissions(PERM.studioEntity)
  @ApiOperation({ summary: 'Re-activate a published entity' })
  @ApiZodBody('EntityStatusRequest')
  @ApiEnvelope('EntityDetail')
  activate(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.studio.setStatus(auth, key(k), true, parseOrThrow(EntityStatusRequest, body));
  }
}

/**
 * PHASE6_CONTRACT §2 / §11.3 — records of organization entities (web + mobile). The permission is per entity
 * (entity.<key>.<action>), so it is checked in the service: routes are @AuthenticatedOnly.
 */
@ApiTags('entities')
@ApiBearerAuth()
@Controller('entities')
@RequiresModule(ENTITY_MODULE)
export class EntityRecordsController {
  constructor(private readonly records: EntityRecordsService) {}

  @Get()
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'Active entities the caller may view, with published definitions and `can` flags' })
  @ApiEnvelope('PublishedEntityList')
  entities(@Auth() auth: AuthContext, @Req() req: Request) {
    return this.records.publishedList(auth, authzOf(req));
  }

  @Get(':key')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'Published definition of one entity (entity.<key>.view)' })
  @ApiEnvelope('PublishedEntity')
  entity(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string) {
    return this.records.publishedOne(auth, authzOf(req), key(k));
  }

  @Get(':key/records')
  @AuthenticatedOnly()
  @ApiOperation({
    summary:
      'Records in scope (entity.<key>.view), newest change first, keyset cursor. Filters: state, ownerUserId, nodeId, ' +
      'search (full text over title + search fields), f.<searchField>=<value>. Phase 10: sort=updatedAt|createdAt|' +
      'status|<sortable field key> + order=asc|desc (keyset on sort value + id, empty values last); unknown or ' +
      'non-sortable field → 400 NOT_SORTABLE',
  })
  @ApiQuery({ name: 'sort', required: false })
  @ApiQuery({ name: 'order', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'state', required: false })
  @ApiEnvelope('EntityRecordList', { paginated: true })
  async list(
    @Auth() auth: AuthContext,
    @Req() req: Request,
    @Param('key') k: string,
    @Query() query: Record<string, unknown>,
  ) {
    const { q, filters } = listQuery(query);
    const r = await this.records.list(auth, authzOf(req), key(k), q, filters);
    return paginated(r.items, r.nextCursor, r.hasMore);
  }

  @Post(':key/records')
  @AuthenticatedOnly()
  @Idempotent()
  @ApiOperation({ summary: 'Create a record (entity.<key>.create). Idempotency-Key honoured' })
  @ApiZodBody('EntityRecordCreateRequest')
  @ApiEnvelope('EntityRecord')
  create(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Body() body: unknown) {
    return this.records.create(auth, authzOf(req), key(k), parseOrThrow(RecordCreateRequest, body));
  }

  @Get(':key/records/export.csv')
  @AuthenticatedOnly()
  @ApiOperation({
    summary:
      'CSV of the records in scope (entity.<key>.export + view; ≤ EXPORT_MAX_ROWS). Phase 10: accepts the list query ' +
      '(state, ownerUserId, nodeId, ids, near me, search, f.<searchField>, sort, order) with the same validation, so ' +
      'the file holds what the list shows, in its order; cursor / limit are ignored (every matching row)',
  })
  @ApiQuery({ name: 'sort', required: false })
  @ApiQuery({ name: 'order', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'state', required: false })
  async exportCsv(
    @Auth() auth: AuthContext,
    @Req() req: Request,
    @Param('key') k: string,
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ) {
    const { q, filters } = listQuery(query);
    const r = await this.records.exportCsv(auth, authzOf(req), key(k), q, filters);
    sendCsv(res, r.filename, r.body);
  }

  @Post(':key/imports')
  @AuthenticatedOnly()
  @ApiOperation({
    summary: 'CSV import job (entity.<key>.import): validate every row; dryRun (default) or any error writes nothing',
  })
  @ApiZodBody('EntityRecordImportRequest')
  @ApiEnvelope('DataJob')
  importCsv(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Body() body: unknown) {
    return this.records.importCsv(auth, authzOf(req), key(k), parseOrThrow(RecordImportRequest, body));
  }

  @Get(':key/imports/:id')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'Import job with its error report' })
  @ApiEnvelope('DataJob')
  job(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Param('id') id: string) {
    return this.records.job(auth, authzOf(req), key(k), uuidParam(id));
  }

  @Get(':key/records/:id')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'One record (out of scope → 404)' })
  @ApiEnvelope('EntityRecord')
  get(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Param('id') id: string) {
    return this.records.get(auth, authzOf(req), key(k), uuidParam(id));
  }

  @Patch(':key/records/:id')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'Update (entity.<key>.update): data merged, re-validated; version; pending approval → 409' })
  @ApiZodBody('EntityRecordUpdateRequest')
  @ApiEnvelope('EntityRecord')
  update(
    @Auth() auth: AuthContext,
    @Req() req: Request,
    @Param('key') k: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.records.update(auth, authzOf(req), key(k), uuidParam(id), parseOrThrow(RecordUpdateRequest, body));
  }

  @Delete(':key/records/:id')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'Soft delete (entity.<key>.delete, web); unique values released' })
  @ApiZodBody('EntityRecordDeleteRequest')
  remove(
    @Auth() auth: AuthContext,
    @Req() req: Request,
    @Param('key') k: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.records.remove(auth, authzOf(req), key(k), uuidParam(id), parseOrThrow(RecordDeleteRequest, body));
  }

  @Get(':key/records/:id/relations')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'Relations of a record' })
  @ApiEnvelope('EntityRelationList')
  relations(@Auth() auth: AuthContext, @Req() req: Request, @Param('key') k: string, @Param('id') id: string) {
    return this.records.relations(auth, authzOf(req), key(k), uuidParam(id));
  }

  @Post(':key/records/:id/relations')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'Relate a record (entity.<key>.update); ONE cardinality → 409 RELATION_EXISTS' })
  @ApiZodBody('EntityRelationCreateRequest')
  @ApiEnvelope('EntityRelation')
  addRelation(
    @Auth() auth: AuthContext,
    @Req() req: Request,
    @Param('key') k: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.records.addRelation(
      auth,
      authzOf(req),
      key(k),
      uuidParam(id),
      parseOrThrow(RelationCreateRequest, body),
    );
  }

  @Delete(':key/records/:id/relations/:relId')
  @AuthenticatedOnly()
  @ApiOperation({ summary: 'Remove a relation' })
  removeRelation(
    @Auth() auth: AuthContext,
    @Req() req: Request,
    @Param('key') k: string,
    @Param('id') id: string,
    @Param('relId') relId: string,
  ) {
    return this.records.removeRelation(auth, authzOf(req), key(k), uuidParam(id), uuidParam(relId));
  }
}

/** PHASE6_CONTRACT §2 / §11.3 — custom fields of core objects. */
@ApiTags('admin')
@ApiBearerAuth()
@Controller()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class CustomFieldsController {
  constructor(private readonly fields: CustomFieldsService) {}

  @Get('admin/custom-fields')
  @SkipDevice()
  @RequirePermissions(PERM.customFieldManage)
  @ApiOperation({ summary: 'Custom-field schema per core object (customer, user, visit, task, claim, plan)' })
  @ApiEnvelope('CustomFieldsList')
  list(@Auth() auth: AuthContext) {
    return this.fields.list(auth);
  }

  @Put('admin/custom-fields/:target')
  @SkipDevice()
  @RequirePermissions(PERM.customFieldManage)
  @ApiOperation({ summary: 'Publish a new version (version = current, 0 first); schema checked by the engine' })
  @ApiZodBody('CustomFieldsPutRequest')
  @ApiEnvelope('CustomFieldsView')
  put(@Auth() auth: AuthContext, @Param('target') t: string, @Body() body: unknown) {
    return this.fields.put(auth, target(t), parseOrThrow(CustomFieldsPutRequest, body));
  }

  @Get('custom-fields/:target')
  @RequireAnyPermission(PERM.customFieldManage, PERM.customerView, PERM.employeeView, PERM.mobileAccess)
  @ApiOperation({ summary: 'Published custom-field schema of a core object (clients render it with the form engine)' })
  @ApiEnvelope('CustomFieldsView')
  get(@Auth() auth: AuthContext, @Param('target') t: string) {
    return this.fields.get(auth.tenantId, target(t));
  }
}
