import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { SkipDevice } from '../common/decorators/route-flags.js';
import { sendCsv } from '../common/export/csv.js';
import { AppError } from '../common/errors/app-error.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  ListKey,
  MasterListCreateRequest,
  MasterListUpdateRequest,
  MasterOptionsQuery,
  MasterValueCreateRequest,
  MasterValuesImportRequest,
  MasterValuesQuery,
  MasterValuesReorderRequest,
  MasterValueUpdateRequest,
  MeTerminologyQuery,
  TerminologyPutRequest,
  VersionedReason,
} from '../contracts/masters.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ACTIVE_SUBSCRIPTION } from '../saas/module-keys.js';
import { MastersService } from './masters.service.js';
import { TerminologyService } from './terminology.service.js';

const key = (k: string) => {
  const r = ListKey.safeParse(k);
  if (!r.success) throw new AppError('NOT_FOUND', 'List not found');
  return r.data;
};

/** PHASE6_CONTRACT §1 / §11.2 — masters (configurable lists) and terminology. Core configuration (no module). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class MastersController {
  constructor(
    private readonly masters: MastersService,
    private readonly terminology: TerminologyService,
  ) {}

  @Get('masters')
  @RequireAnyPermission(PERM.mastersView, PERM.mastersManage)
  @ApiOperation({ summary: 'Master lists with value counts (live lists only), ordered by sortOrder, key' })
  @ApiEnvelope('MasterListList')
  lists(@Auth() auth: AuthContext) {
    return this.masters.lists(auth);
  }

  @Post('masters')
  @RequirePermissions(PERM.mastersManage)
  @ApiOperation({
    summary: 'Create a list (key immutable; a deleted key cannot be reused → 409 DUPLICATE KEY_RETIRED)',
  })
  @ApiZodBody('MasterListCreateRequest')
  @ApiEnvelope('MasterListDetail')
  createList(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.masters.createList(auth, parseOrThrow(MasterListCreateRequest, body));
  }

  @Get('masters/:key')
  @RequireAnyPermission(PERM.mastersView, PERM.mastersManage)
  @ApiOperation({ summary: 'A list with all live values (active and inactive)' })
  @ApiEnvelope('MasterListDetail')
  list(@Auth() auth: AuthContext, @Param('key') k: string) {
    return this.masters.list(auth, key(k));
  }

  @Patch('masters/:key')
  @RequirePermissions(PERM.mastersManage)
  @ApiOperation({ summary: 'Update list labels / description / allowCustom / sortOrder (version + reason)' })
  @ApiZodBody('MasterListUpdateRequest')
  @ApiEnvelope('MasterListDetail')
  updateList(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.masters.updateList(auth, key(k), parseOrThrow(MasterListUpdateRequest, body));
  }

  @Delete('masters/:key')
  @RequirePermissions(PERM.mastersManage)
  @ApiOperation({
    summary: 'Soft-delete a list. System lists → 409 SYSTEM_LIST; a list other lists depend on → 409 LIST_IN_USE',
  })
  @ApiZodBody('VersionedReasonRequest')
  deleteList(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.masters.deleteList(auth, key(k), parseOrThrow(VersionedReason, body));
  }

  @Get('masters/:key/values')
  @RequireAnyPermission(PERM.mastersView, PERM.mastersManage)
  @ApiOperation({ summary: 'Values of a list (includeInactive default true; parentValueId filters a dependent list)' })
  @ApiQuery({ name: 'includeInactive', required: false, enum: ['true', 'false'] })
  @ApiQuery({ name: 'parentValueId', required: false })
  @ApiEnvelope('MasterValueList')
  values(@Auth() auth: AuthContext, @Param('key') k: string, @Query() q: unknown) {
    return this.masters.values(auth, key(k), parseOrThrow(MasterValuesQuery, q));
  }

  @Post('masters/:key/values')
  @RequirePermissions(PERM.mastersManage)
  @ApiOperation({ summary: 'Add a value (code unique per list; a deleted code is revived with the same id)' })
  @ApiZodBody('MasterValueCreateRequest')
  @ApiEnvelope('MasterValue')
  createValue(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.masters.createValue(auth, key(k), parseOrThrow(MasterValueCreateRequest, body));
  }

  // Literal paths are declared before `values/:id`.
  @Post('masters/:key/values/reorder')
  @RequirePermissions(PERM.mastersManage)
  @ApiOperation({ summary: 'Set the value order (ids first in the given order, the rest keep theirs after them)' })
  @ApiZodBody('MasterValuesReorderRequest')
  @ApiEnvelope('MasterValueList')
  reorder(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.masters.reorder(auth, key(k), parseOrThrow(MasterValuesReorderRequest, body));
  }

  @Get('masters/:key/values/export.csv')
  @RequireAnyPermission(PERM.mastersView, PERM.mastersManage)
  @ApiOperation({
    summary: 'CSV of the live values: code,label_en,label_hi,label_mr,color,active,sort_order,parent_code,metadata',
  })
  async exportCsv(@Auth() auth: AuthContext, @Param('key') k: string, @Res() res: Response) {
    const r = await this.masters.exportCsv(auth, key(k));
    sendCsv(res, r.filename, r.body);
  }

  @Post('masters/:key/values/import')
  @RequirePermissions(PERM.mastersManage)
  @ApiOperation({
    summary:
      'CSV import (export format; upsert by code, never deletes). All rows are validated first: any error → nothing ' +
      'written, errors[] by row. dryRun previews counts',
  })
  @ApiZodBody('MasterValuesImportRequest')
  @ApiEnvelope('MasterImportResult')
  importCsv(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.masters.importCsv(auth, key(k), parseOrThrow(MasterValuesImportRequest, body));
  }

  @Patch('masters/:key/values/:id')
  @RequirePermissions(PERM.mastersManage)
  @ApiOperation({ summary: 'Update a value (labels, color, metadata, parent, order, active); version + reason' })
  @ApiZodBody('MasterValueUpdateRequest')
  @ApiEnvelope('MasterValue')
  updateValue(@Auth() auth: AuthContext, @Param('key') k: string, @Param('id') id: string, @Body() body: unknown) {
    return this.masters.updateValue(auth, key(k), uuidParam(id), parseOrThrow(MasterValueUpdateRequest, body));
  }

  @Delete('masters/:key/values/:id')
  @RequirePermissions(PERM.mastersManage)
  @ApiOperation({
    summary:
      'Soft-delete a value. System values → 409 SYSTEM_VALUE (deactivate instead); parent of values → VALUE_IN_USE',
  })
  @ApiZodBody('VersionedReasonRequest')
  deleteValue(@Auth() auth: AuthContext, @Param('key') k: string, @Param('id') id: string, @Body() body: unknown) {
    return this.masters.deleteValue(auth, key(k), uuidParam(id), parseOrThrow(VersionedReason, body));
  }

  @Get('terminology')
  @RequireAnyPermission(PERM.terminologyManage, PERM.orgProfileView)
  @ApiOperation({ summary: 'Terminology catalogue with the organization overrides and effective labels; version' })
  @ApiEnvelope('TerminologyResponse')
  getTerminology(@Auth() auth: AuthContext) {
    return this.terminology.get(auth);
  }

  @Put('terminology')
  @RequirePermissions(PERM.terminologyManage)
  @ApiOperation({
    summary:
      'Replace the override set (absent / null key → Sumago default). Unknown keys → 400; stale version → 409 ' +
      'VERSION_CONFLICT; bumps config_version',
  })
  @ApiZodBody('TerminologyPutRequest')
  @ApiEnvelope('TerminologyResponse')
  putTerminology(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.terminology.put(auth, parseOrThrow(TerminologyPutRequest, body));
  }
}

/**
 * §11.9 (P6-B5): master values for FORM FILLING — any signed-in user of the organization, web or mobile, active values
 * only (DECISIONS 2026-12-16 "Master values for form filling"). The admin endpoints above stay for the editor.
 */
@ApiTags('masters')
@ApiBearerAuth()
@Controller('masters')
@SkipDevice()
@AuthenticatedOnly()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class MasterOptionsController {
  constructor(private readonly masters: MastersService) {}

  @Get(':key/values')
  @ApiOperation({
    summary:
      'Active values of a list for filling a form (any signed-in user). parentValueId / parentCode filter a dependent ' +
      'list; unknown / deleted list → 404',
  })
  @ApiQuery({ name: 'parentValueId', required: false })
  @ApiQuery({ name: 'parentCode', required: false })
  @ApiEnvelope('MasterOptions')
  values(@Auth() auth: AuthContext, @Param('key') k: string, @Query() q: unknown) {
    return this.masters.options(auth, key(k), parseOrThrow(MasterOptionsQuery, q));
  }
}

/**
 * §11.9 (P6-B6): effective terminology of the signed-in person (any authenticated user; DECISIONS 2026-12-16
 * "Terminology for every signed-in user").
 */
@ApiTags('auth')
@ApiBearerAuth()
@Controller('me')
@SkipDevice()
@AuthenticatedOnly()
export class MeTerminologyController {
  constructor(private readonly terminology: TerminologyService) {}

  @Get('terminology')
  @ApiQuery({ name: 'lang', required: false, enum: ['en', 'hi', 'mr'] })
  @ApiOperation({
    summary:
      'Effective terms for the signed-in user: label per key in `lang` (fallback en, then the key) plus all languages; ' +
      'version + configVersion (refetch when config_version changes)',
  })
  @ApiEnvelope('MeTerminologyResponse')
  get(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.terminology.mine(auth, parseOrThrow(MeTerminologyQuery, q).lang);
  }
}
